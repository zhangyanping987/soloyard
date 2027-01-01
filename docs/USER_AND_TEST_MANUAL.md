# Soloyard 完整使用与测试手册

本手册面向 **日常使用者、多机管理员与开发者**，完整说明 `soloyard` 的架构分工、部署配对、Web 控制台操作、Claude / Antigravity 协同规范，以及从 **L0 到 L5 的分层测试验收流程**。

> **网页交互版手册**：服务启动后，可直接打开浏览器访问 **`http://127.0.0.1:4310/guide`**（或在控制台右上角 `⋯` 菜单点击 **「使用手册」** / 按 `⌘K` 搜索 `Guide`），内含交互拓扑图、**一键本机实时在线自检**、可勾选进度的测试清单与 FAQ 搜索。
>
> **专题文档**：
> - 架构与设计取舍：[DESIGN.md](DESIGN.md)
> - 多机部署分步教程：[MULTI_NODE_GUIDE.md](MULTI_NODE_GUIDE.md)
> - 仓库级 AI 说明：[AGENTS.md](../AGENTS.md) · [SKILL.md](../skills/agent-fleet/SKILL.md)

---

## 1. 架构与角色分工总览

`soloyard` 采用 **控制面与代码任务面完全解耦** 的双通道架构：

```mermaid
flowchart LR
    Boss["老板（你）<br/>对话管理层 · 看 Web 看板"]
    Hub["主节点 Hub<br/>Claude / Antigravity 总经理 & 负责人<br/>Web 看板 127.0.0.1:4310 · MCP 派单"]
    Relay["云中继 bell-relay（可选）<br/>纯出站 HTTPS · 零端口 · 不落盘<br/>SSE 门铃 + AES-256-GCM 盲转发"]
    GH["GitHub 私有仓库<br/>plan.md · refs/claims/*<br/>PR + Actions merge-gate"]
    W1["算力分节点 worker-gpu<br/>bwrap 沙箱 · Copilot / 豆包 / WB"]
    W2["更多分节点 worker-b…<br/>任意网络一键配对 · 自动同步项目"]

    Boss <-->|"对话 / Web"| Hub
    Hub <-->|"E2E 密文 /rpc"| Relay
    Relay <-->|"SSE / 密文回传"| W1
    Relay <-->|"SSE / 密文回传"| W2
    Hub -->|"派单 / 验收"| GH
    GH -.->|"Webhook 门铃"| Relay
    W1 <-->|"抢锁 / 提 PR"| GH
    W2 <-->|"抢锁 / 提 PR"| GH
```

### 四层管理身份体系

| 身份 | 所在位置 | 职责边界 | 推荐配置 |
|---|---|---|---|
| **老板（用户）** | 主节点浏览器 / 对话窗口 | 提需求、看总看板、对高风险动作与 PR 结果拍板 | 只和总经理、各项目负责人沟通 |
| **总经理（`gm`）** | 任意外部 MCP 客户端（Codex / Gemini / Copilot / Antigravity / Cursor / Claude Code 等） | 跨项目全局视角：统筹排期、角色分工（`fleet_roles`）、节点运维（`fleet_ops`）与暂停/恢复；约定同一时刻仅一个 GM 决策会话 | 主节点建议勾选 **仅看板模式（`roles: []`）** |
| **项目负责人（`lead:<repo>`）** | 主节点独立长期会话（如 `项目A \| 负责人`） | 单仓库隔离视角：拆解任务、派单、介入卡死任务、验收报告 | 服务端硬拦截跨仓库操作与 `pause_resume` |
| **通用执行池** | 各分节点（单设备时与主节点同机） | 自动按能力标签、槽位和 CLI 可用度领活、沙箱执行、提交 PR | `dev` / `frontend` / `art` / `research` / `qa` |

### 双通道解耦

- **控制面（云隧道 `relay://` 或局域网直连）**：负责实时查询各节点状态、CLI 体检、跨节点同步 GitHub 登录态、同步项目元数据与远程发起控制动作。**不传源码、不存仓库明文。**
- **代码与任务面（GitHub 私有仓库，或你自己的一台电脑）**：所有任务计划（`plan.md`）、原子抢锁（`refs/claims/<task>` + Fencing `epoch`）、代码分支（`task/<id>-e<epoch>`）、PR 与服务端 `merge-gate` 门禁全部独立走 GitHub。

---

## 2. 安装与三种部署模式

安装脚本自动检测并补齐 **Node.js LTS（`>= 18.15`，默认便携版 `22.14.0`）**、**Git（`>= 2.37`）** 及可选工具（Linux `bubblewrap`、`gh` CLI），注册开机自启，并自动执行 `soloyard setup-agent` 接入本机已安装的 AI 客户端。

### 模式一：单设备模式（零门槛，推荐新手体验）

1 台电脑身兼主节点（管理/看板）与分节点（执行），仅监听 `127.0.0.1:4310`，不需要中继服务器：

```bash
# Linux / macOS
curl -fsSL https://raw.githubusercontent.com/zhangyanping987/soloyard/main/scripts/install.sh | bash
```

```powershell
# Windows PowerShell（免管理员）
irm https://raw.githubusercontent.com/zhangyanping987/soloyard/main/scripts/install.ps1 | iex
```

安装后打开 `http://127.0.0.1:4310`，跟着安装向导走：选用途 → 登录 GitHub（项目存在自己电脑上可跳过）→ 登录 AI 工具 → 加项目、选团队，就能派任务。

---

### 模式二：多机 · 云中继模式（推荐 / 方案 A，跨网与隔离虚拟机通用）

所有节点只向云端 `bell-relay` 发起**出站 HTTPS** 连接，无需开放 `0.0.0.0` 端口、无需 WireGuard、无需为每台机器改 Nginx；控制载荷使用目标节点的 `accessToken` 做 **AES-256-GCM 端到端加密**，云端无密钥、纯内存盲转发、不落盘。

1. **云服务器部署 `bell-relay`**：
   ```bash
   curl -fsSL https://raw.githubusercontent.com/zhangyanping987/soloyard/main/scripts/install.sh | bash -s -- relay
   ```
   若 Nginx 启用了 GeoIP 拦截，务必放行以下 5 个精确路径（均受 HMAC 或 `NODE_TOKENS` Bearer 严格鉴权）：
   ```nginx
   set $af_block $geoip_final_block;
   if ($uri ~ ^/bell/(gh-hook|events|ack|rpc|rpc-reply)$) {
       set $af_block 0;
   }
   if ($af_block) {
       return 403;
   }
   ```
   后续每新增一台节点，直接在云服务器上执行（免手改 JSON，自动备份并重启）：
   ```bash
   soloyard relay-node add <nodeId> --url https://relay.example.com/bell
   ```

2. **主节点与分节点各自安装并接入门铃**：
   - 在每台机器完成安装后，打开 `http://127.0.0.1:4310` → **`⋯ → 安装向导`** → 连接云服务器 → 填入 `https://relay.example.com/bell` 与该节点专属 `NODE_TOKEN` → 保存。
   - 确认状态变为 **`RELAY_CONNECTED`**（已连接）。

3. **分节点生成云中继配对码（免开端口、免重启）**：
   - 分节点打开 **「电脑」** → 在 **「通过云服务器连接」** 里点 **「生成配对码」**；
   - 复制配对码：`fleet-peer://relay://<nodeId>#<token>#<nodeId>`。

4. **主节点配对、同步 GitHub 与项目**：
   - 主节点打开 **「电脑」**（或 `/guide` 向导「配对分节点」步骤）→ 粘贴配对码 → 点 **「测试连接并添加」**（若分节点尚未登录 GitHub 且主节点已登录，会自动加密补同步）；
   - 随时可点单节点 **「同步 GitHub」** 或 **「🔄 同步 GitHub 登录到全部在线分节点」**（`POST /api/peers/sync-github` `{ "peerId": "ALL" }`），通过 E2E 加密隧道安全同步；
   - 主节点在 **「AI 工具」** 步骤中按需启用并实测执行 CLI（如 `codex` / `agy` / `copilot`），供任意外部 MCP 管理客户端按岗位调度；有风控风险的 CLI 可放入 `disabledClis` 全路径禁用并在界面默认隐藏（不影响同名客户端作为外部 MCP 客户端接入）；
   - 在 **「AI 工具」** 与 `/guide` 可直接查看每个 CLI 的 **登录态、计费口径、积分/套餐余量、今日调用次数**，支持一键 **「查额度」**（WorkBuddy 复用 `~/.workbuddy-cli/auth.json` 纯只读查询积分，绝不轮换桌面端刷新令牌）；
   - 点击 `⋯` → **「+ 加入项目」**，填写项目中文简称，主节点勾选 **「只看进度，这台电脑不干活」**，保持勾选 **「同时加到其他已连接的电脑上」**（保留分节点已有岗位）；
   - 切到分节点视角，打开项目「设置」，按本机硬件分配岗位（如 GPU 机配 `art-1` / `dev-1`）。

---

### 模式三：多机 · 局域网 / Tailscale 直连模式（同内网低延迟）

适合同一局域网或已组 Tailscale / WireGuard 的机器：

1. 在分节点 **「电脑」** 中展开 **「同一个局域网里直接连」**；
2. 开启监听 `0.0.0.0`（放行防火墙 TCP `4310`），重启服务并复制 `fleet-peer://http://<LAN-IP>:4310#<token>`；
3. 在主节点粘贴配对码测试并添加。

> **提示**：如果主节点运行在存在 RFC1918 内网隔离的虚拟机（如 Lima VM NAT）中，直连内网 IP 会被宿主机网关拦截，请直接使用 **模式二（云中继模式）**。

---

## 3. Web 控制台（`http://127.0.0.1:4310`）完整使用指南

给日常使用者看的说明在网页里：`⋯ → 使用手册`。下面是技术细节。

| 入口 / 快捷键 | 功能 |
|---|---|
| **派任务 / `N`** | “说目标”：写一句想做到什么，主控电脑上的 AI 拆成最多 8 条任务，看过再派。“自己写一条”：选项目（来自全部已连接的电脑）、岗位和验收标准；更多要求里有前置任务、指定电脑、`需:` 和 `占:heavy` |
| **电脑** | 通过云服务器或局域网配对、同步 GitHub 登录和项目 |
| **GitHub / 通知** | 看单台电脑时出现；没登录会跳到安装向导，已登录则管理登录；通知是这台电脑连云服务器的设置 |
| **↻ / `R`** | 立即刷新 |
| **`⋯`** | 加入项目、账号与额度、AI 成绩单、项目记忆、暂停接活、设置中心、安装向导、使用手册。更新、清理、操作记录、问题反馈在设置中心里 |
| **简略 / 详细** | 简略只看项目、任务和要处理的事；详细再加上每台电脑、最近动态和技术信息。选择会记住 |
| **`Ctrl+K` / `⌘K`** | 搜索上面这些功能、项目和电脑 |
| **`/`** | 搜索任务 |

### 加项目、团队和准备

- **团队模板**：加项目时选“一人公司 / 一个帮手 / 小开发组 / 完整团队”或自己存的模板，岗位按这台电脑装好的 AI 分配，验收和写代码的尽量不是同一个。详细模式能逐个岗位改模型、思考强度、备用 AI 和范围，“把这些岗位存成模板”下次再用（`worker.json` 的 `teamTemplates`）。
- **准备项目**：建工作分支、`plan.md`、自动检查和合并的流程（`POST /api/config/project/prepare`）。没有合并流程的项目不会派活，首页有按钮能补。已经有同名文件时先问要不要换；已经能合进同一个分支的旧流程不动。用别的方式合并的项目写 `ownMerging: true`。
- **开工前先跑**（项目设置里，`setupCommand`）：例如 `npm ci`。依赖文件变了、或者装好的文件夹没了才重跑，装出来的文件夹不会提交。
- **看改了什么**：任务详情里展开，点一行写意见，写完一起打回。
- **模型和思考强度**：每天问各工具一次，能在 AI 的窗口（“换平时用的模型”）、岗位和任务里点选。

### 核心面板与工作区

1. **KPI 统计条与状态筛选**：一眼查看待做、正在做、待验收、卡住的数量；点一下只看那一类，右侧支持「看板 / 列表 / 关系图」切换与「已完成 (N)」开关。
   任务没人能接、或一直等着已放弃的任务，会出现在“要你处理”里；点开任务即可“换人做”“不等 #N 了”，任务窗口里还有“不做了”（可“重新放回待做”）。
2. **任务 & 人物看板（`#projectBoard`）**：
   - 每个项目卡片展示中文简称（`displayName`）和岗位，正在做的任务标在岗位上；
   - 点击项目卡片直接过滤下方看板；主节点勾选 `roles: []` 即进入 **纯看板 / 指挥部模式**（只同步进度、不抢活）；
   - **「复制负责人开场白」** 贴给一个 AI 会话，它就是这个项目的负责人。
3. **管理 AI 工具（CLI）**：
   - 内置 **7 个适配器**：`codex`、`gemini`、`copilot`、`opencode`、`aider`、`doubao`、`agy`；
   - 自动发现本地第三方 CLI（`workbuddy`、`codebuddy`、`grok`、`cursor-agent`、`qwen`、`kimi`），并按已装的 AI 软件推荐缺的命令行，支持一键接入与标准 **ACP Agent 协议**（`protocol: "acp"`）；
   - 自动过滤 VS Code 的 `/usr/share/code/bin/copilot-shim/copilot` 占位脚本，确保识别真正的 `@github/copilot` 可执行文件；
   - 一键登录（自动弹出授权链接/设备码，豆包自动渲染扫码二维码 PNG），API Key 以 `0600` 权限存在 `<dataDir>/.cli-env.json` 且永不回传前端；
   - 支持单个/一键顺序 **L3 冒烟实测**，结果持久化于 `<dataDir>/cli-smoke.json` 并按可用度自动排序（**`可写代码` > `仅对话` > `额度受限` > `未登录` > `异常退出`**）。
4. **外部总经理 / 项目负责人协同（MCP）**：
   - Web 页面专注任务看板与多机运维，不内置对话窗口；对话统一在你的 Claude / Antigravity 会话中进行；
5. **任务详情抽屉 & 运维工具**：
   - 查看任务说明、AI 的结果和日志；待验收时可通过（有图就勾选留用的）或打回；
   - **「换一个 AI 马上接手」**：实时校验槽位、能力与 `maxConcurrent` 并真实 `tryClaim`（占用未强占返回 `409`，勾选「有电脑正在做也马上换人」需二次确认并记入 `audit.log`）；
   - 选中一台电脑时，底部“AI 和额度”栏列出它的每个 AI（点开就是账号窗口），详细模式还显示沙箱级别（`bwrap` / `env-only`）、磁盘余量、审计日志（支持结构化筛选与复制 JSONL）和一键缓存清理（GC）。体检栏只在「详细」模式显示。
6. **控制台秒开与刷新优化**：
   - 新增 4 合 1 轻量接口 `GET /api/node-snapshot`（一次拿齐 `status`、`tasks`、`config`、`doctor`、`accounts`），将跨节点 RPC 减为原来的 **1/4**；
   - `/api/fleet/overview` 内置 **SWR 缓存**（`10s` TTL + 单飞去重 + 失败退避 `10s→20s→30s` + 冷启动 `1.2s` 预算），手动点击 `↻` 带 `?fresh=1` 强制穿透；前端首屏先渲染本机数据，并对 SSE `update` 做防抖合并。
8. **单设备多账号、额度查看与自动切换（`#accountsModal`）**：
   - 入口：`⋯` 更多菜单 → **「账号与额度」**，每个账号一张小卡，点开是它自己的窗口（登录、测试、额度、自查都在里面）；
   - 多账号默认关闭（`worker.json` 的 `multiAccount`），在 `⋯ → 设置中心` 里打开后才能加第二个账号；关掉时换回电脑上登录的账号，另外加的账号保留；
   - 隔离方式：支持 **独立目录（OAuth / 扫码，`HOME` + XDG 全隔离，Linux `bwrap` 内先 `--tmpfs` 遮蔽整个 `accounts/` 再仅挂载当前账号目录）** 和 **独立 API Key（存于 `<dataDir>/.cli-env.json` 权限 `0600` 的 `<cli>@<accountId>` 键下）**；
   - 额度与自动切换：自动从运行输出/冒烟结果识别 `resets ...`、`remaining/limit`、`credits/积分`；开启「额度耗尽自动切换」后，某账号触发限流/冷却时自动切换到下一个可用账号并记录 `account_failover` 审计日志；
   - 接口：`GET /api/accounts`、`POST /api/accounts`（HTTP 强制剥离 `quotaCommand`）、`DELETE /api/accounts`、`POST /api/accounts/switch`、`POST /api/accounts/failover`、`POST /api/accounts/multi`、`POST /api/accounts/check`。

9. **关系图（谁在等谁）**：
   - 工具栏切到「关系图」，每个项目一张，从上往下做；实线是「等 N」（做完就行），虚线是「等 N 验收」（要验收通过）；规则和派活时用的一样；
   - 最上面写着先处理哪件、做完后哪些能开工；点一个任务看它卡着谁，再点一次开详情；
   - 互相等、等了不存在的任务、等了已放弃的任务，会用红条列出编号。
10. **AI 成绩单（`⋯ → AI 成绩单`）**：
   - 按 AI 工具、岗位、项目（详细模式再加电脑、模型）看任务数、一次通过率、返工、平均用时和花费，点一行看具体任务；
   - 数据来自各电脑的 `audit.log`（按 `runId` 去重）和 `plan.md` / `docs/tasks/done.md` 里的交活、验收记录；不读提示词、日志和账号；
   - 花费只列工具自己报出来的，不估算，没有的写「未知」；接口 `GET /api/stats?by=&days=&repo=&cli=&role=&pc=&model=`。
11. **项目记忆（`⋯ → 项目记忆`）**：
   - 存在项目工作分支的 `.agent-fleet/memory.json`，每条有结论、适用范围、来源、确认人和修改记录；干活的 AI 改不了它（合并门禁保护这个文件夹）；
   - 验收通过时，AI 负责人可以提一条建议，等人点「记住」才算数；新任务只带上已确认的，最多约 1500 字；
   - 和任务要求对不上时，AI 以任务为准并在总结里说明；可按项目关掉。接口 `GET /api/memory?repo=`、`POST /api/memory/change`。

### 接入一个或多个 Grok Bot

Grok Build 在接单电脑上运行命令行。Grok Bot 通过 Webhook 收到请求，在云电脑或它绑定的设备上执行。调度器按接入电脑计算资源，无法确认 Bot 实际使用哪张显卡。

1. 在“AI 工具”选择实际干活的电脑，点“添加 Bot”。纯云端任务选一台常开电脑即可。需要显卡或本机软件时，将 Bot 固定绑定到接入电脑，运行中不要切换设备。
2. 第一个默认用 `grok-bot`，下一个可用 `grok-bot-2`，显示名可以写具体分工。修改已有 Bot 时从它的账号卡片进入，保留原代号。旧电脑若不支持新弹窗，先升级该电脑上的程序。
3. 按弹窗提示在对应 Bot 创建自动任务。只在设置窗口填写网址和密钥，点击“保存并试叫一次”。收到回应后再派小任务检查交付，确认能够推送到临时分支。
4. 一个 Bot 在所有电脑上只接一次。本机重复网址会拒绝保存，多台在线电脑出现同一网址会提醒，请核对后只保留一处启用。提醒不会停止任务，离线或旧版电脑仍要单独核对。同一 Bot 配了不同网址时也要人工核对。
5. 多个 Bot 可以分别分配到不同岗位。同一账号可能共用额度。遇到 HTTP 429，先看其他 Bot 的用量。90 分钟仍未交活时，检查是否在等待人工批准、是否有仓库推送权限。

### 反馈和建议的操作范围

主控可查看其他电脑上提交的反馈。要更新、重试或执行修复，请在最初提交反馈的电脑上操作。主控本机发起的反馈可以派给其他电脑诊断。主控建议的查看、模式切换和执行均在本机进行。

单次任务最长 `maxRunMinutes`（默认 180 分钟）。到点没做完会留住成果和会话，马上接着做；连续 3 次还没做完才标「阻塞」。

---

## 4. Claude / Antigravity 直接协同与 `plan.md` 规范

### 自动集成与 MCP 工具

运行 `soloyard setup-agent`（安装脚本会自动执行）即可将 `SKILL.md` 与 `mcpServers["agent-fleet"]` 安全合并到本机已安装的 AI 客户端（Claude Code / Antigravity / Codex / Cursor / Copilot CLI 等）：

| 工具名称 | 作用 |
|---|---|
| `fleet_overview` | 获取全局多机在线状态、项目进度、冲突预警与活跃运行 |
| `fleet_tasks` | 按仓库/状态查询任务列表与认领信息 |
| `fleet_doctor` | 读取环境体检、硬件能力、沙箱级别与 CLI 状态 |
| `fleet_smoke_cli` | 触发指定 CLI 的 L3 沙箱冒烟测试 |
| `fleet_resync` | 立即触发本机或远端节点同步仓库状态 |
| `fleet_pause_resume` | 暂停或恢复节点领活 |
| `fleet_release_claim` | 释放卡死的任务租约 `refs/claims/<task>` |
| `fleet_task_logs` | 读取指定 `runId` 的执行日志 |
| `fleet_upsert_project` | 新增或更新项目配置与岗位 |
| `fleet_sync_projects` | 将主节点项目元数据同步到已配对分节点（保留分节点已有 `roles`） |
| `fleet_task_add` | 向目标仓库 `plan.md` 派发新任务（支持依赖与调度标签） |
| `fleet_intervene` | 对指定任务注入高优先级指导并触发真实抢锁接管 |
| `fleet_task_review` | 验收或打回任务；`selected` 写明选用的图 |
| `fleet_task_edit` | 不做了、重新放回待做、换人做、不等某个任务；有 AI 正在做时不能改。网页上在任务窗口里点 |
| `fleet_roles` | 岗位预设、分配岗位、设置电脑用途 |
| `fleet_cli_toggle` / `fleet_remove_project` | 启停 AI 工具 / 移除项目 |
| `fleet_accounts` | 账号、额度查询与切换 |
| `fleet_memory` | 项目记忆：查看、添加、确认、修改、停用 |
| `fleet_ops` | AI 成绩统计（`stats`）、审计日志、清理、同步 GitHub、读配置 |

### 零套娃管理规范

- 在本地 Claude / Antigravity 中维护固定会话：`总经理` 与 `<项目简称> | 负责人`；
- **直接调用** `fleet_overview` / `fleet_tasks` / `fleet_task_add` / `fleet_intervene` / `fleet_sync_projects` 等工具完成调度；
- 遵循 **「一件事只由一个人说」「新要求先合并重排」** 原则，避免同一任务被两个管理会话重复派单或覆盖需求。

### `plan.md` 调度标签速查

在任务表备注列按需添加以下通用标签，Worker 会自动解析执行：

| 标签 | 示例 | 含义 |
|---|---|---|
| `并行A` / `并行B` / `并行C` | `并行A` | 允许同角色多台机器按 `claim.pc` 并行领活，互不阻塞 |
| `需:<cap>` | `需:gpu,comfyui` | 能力门槛：仅具备全部指定能力标签的节点可领活（如 `gpu`、`ram:high`、`sandbox:bwrap`、`comfyui`、`unity`） |
| `占:<slot>` | `占:heavy` / `占:gpu:1` | 互斥资源槽位：执行期间占用节点对应槽位，防止内存/显存打爆 |
| `节点:<id>` | `节点:worker-gpu` | 定向分配给指定节点名称 |
| `等 N`（`--depends`） | `等 1、2` | 前置任务做完（待验收也算）才开始 |
| `等 N 验收`（`--depends-accepted`） | `等 1、2 验收` | 前置任务要验收通过才开始；被打回就继续等 |

第一条记录（`执行：`、`打回 日期` 等）之前的说明照常识别；记录里只有“整句就是指令”的才算，例如 `…；等 3；…`。AI 汇报里提到的“等 3”不会让任务去等。

自定义岗位模板写在 `worker.json` 的 `rolePresets`（或用 `fleet_roles` 的 `upsert_preset`），保存后“加入项目”里会多一个按钮：

```json
{ "key": "ops", "label": "运维", "id": "ops-1", "needs": ["os:linux"], "slots": { "deploy": 1 },
  "does": "部署和监控脚本", "doesNot": "不改业务代码", "allowedScope": "deploy/**" }
```

`slots` 里的资源要在电脑的 `slots`（如 `"deploy": 1`）或 `exclusiveResources` 里有，否则那台电脑不会接。

---

## 5. 完整分层测试与验收手册（L0 → L5）

建议每次升级、新增分节点或接入新 CLI 后，按 **L0 → L5** 顺序验收：

### L0：静态与安全检查（约 3 秒）

```bash
cd /path/to/soloyard
npm run check
```

- **检查内容**：全部 `.mjs` 与前端 `worker/ui/web/*.js` 语法、JSON Schema 有效性、`scripts/install.sh` 与 `relay/install-relay.sh` Shell 语法、前端调用 `/api/*` 路由覆盖率、硬编码密钥/私钥/个人域名泄漏扫描。
- **通过标准**：退出码 `0`，输出 `CHECK OK: ... leak scan clean`。

---

### L1：单元与集成测试（约 5–15 秒）

```bash
npm test
```

- **覆盖范围（`tests/` 下全部测试文件）**：
  - `test_agent_friendly.mjs`：MCP Server 工具与 `setup-agent`
  - `test_quota_and_transfer.mjs`：各平台额度解析、手动填写、搬项目与导入导出、移除时的清理
  - `test_doctor_and_migrate.mjs`：CLI 发现、`copilot-shim` 过滤、体检与旧配置迁移
  - `test_git_engine_and_lease.mjs`：Git 原子抢锁、续约与释放
  - `test_gm_and_roles.mjs`：总经理/负责人作用域隔离与动作策略
  - `test_maintenance_and_config_store.mjs`：config-store 校验、云中继配对码与 GC
  - `test_merge_finish.mjs` & `test_merge_gate.mjs`：服务端串行合并门禁与角色路径约束
  - `test_plan_and_guard.mjs`：`plan.md` 解析与冲突预警
  - `test_relay.mjs`：`bell-relay` SSE 广播、`/rpc` ↔ `/rpc-reply` 盲转发与 ACK
  - `test_scheduler.mjs`：能力标签、槽位互斥、`maxConcurrent` 与 `并行A`
  - `test_ui_server.mjs`：Control UI 全路由、`/guide` 页面、隧道 `X-AF-Tunnel: 1` 隔离、项目同步
- **通过标准**：全部测试 `pass`，`fail 0`。

---

### L2：节点环境与 CLI 体检

```bash
soloyard doctor --json
```

- **核对清单**：
  - `environment.node` `>= 18.15`，`environment.git` `>= 2.37`；
  - Linux / WSL2 节点确认 `environment.sandbox` 为 `"bwrap"`（若为 `"env-only"`，执行 `sudo apt install -y bubblewrap`）；
  - `environment.freeDiskGb` 充足，GPU / ComfyUI / Unity 等能力标签符合预期；
  - 目标 AI CLI 的 `installed: true` 且路径不是 VS Code 占位 shim。

---

### L3：CLI 沙箱冒烟实测（真实可写代码验证）

方式 A（命令行）：
```bash
soloyard doctor --smoke --json
```
方式 B（网页）：打开 `http://127.0.0.1:4310` → `⋯` → 设置中心 → AI 软件与模型 → **「AI 工具管理」** → 点单个 **「测试能不能用」** 或 **「全部测试」**。

- **实测逻辑**：在临时工作目录的 `bwrap` 沙箱内要求 CLI 计算随机算术并真实写入 `smoke.txt`，同时验证敏感目录隔离。
- **结果判定**：

| 状态徽章 | 含义 | 后续操作 |
|---|---|---|
| **`可写代码` (`ready_code`)** | 算术正确 + 成功写入文件，可放心派发编码任务 | 正常分配岗位 |
| **`仅对话` (`chat_only`)** | 能回答问题但未写出文件（可能无文件系统工具或只读权限） | 检查是否应启用 `protocol: "acp"` 或权限参数 |
| **`额度受限` (`rate_limited`)** | 已登录但触达速率/周额度上限 | 等待重置或切换备用 CLI |
| **`未登录` (`auth_required`)** | 缺少登录态或 API Key | 在弹窗点「登录」或填入 API Key |
| **`异常退出` (`error`)** | 启动报错、权限或锁冲突（如 `RuntimeLock`） | 展开错误详情排查，或参考第 7 节 |

---

### L4：多机云中继加密隧道（方案 A）与权限隔离测试

1. **验证中继门铃在线**：
   ```bash
   curl -sS http://127.0.0.1:4310/api/status | grep -o '"triggerState":"[^"]*"'
   ```
   期望：`"triggerState":"RELAY_CONNECTED"`（单机直连模式为 `POLL_ACTIVE`）。

2. **验证跨节点云隧道连通与 `200` 查询**：
   - 在主节点打开 `http://127.0.0.1:4310` → **「电脑」**；
   - 确认分节点显示在线，传输徽章为 **`☁️ 云隧道`**（或 **`🏠 直连`**）；
   - 调用 `curl -sS http://127.0.0.1:4310/api/fleet/overview` 确认所有在线节点均返回 `online: true`、正确的 `projects` 与 `doctor`。

3. **验证隧道权限隔离（必须返回 `403`）**：
   通过云中继 `POST /bell/rpc` 向分节点发送敏感本机路由请求（`/api/audit`、`/api/agent-setup`、`/api/control/gc`），由于分节点强制附加 `X-AF-Tunnel: 1`，这些路由**必须返回 `HTTP 403`**（不允许远程绕过 loopback 限制）。普通查询 `/api/status` 应返回 `HTTP 200`。

4. **验证项目同步不覆盖分节点岗位**：
   - 先确认分节点某项目已配置岗位（例如 `roles: [{"id":"dev-1",...}]`）；
   - 在主节点修改该项目的中文简称并点击 **「同步项目」**；
   - 检查分节点：中文简称已更新，而原有 `dev-1` 岗位**完好保留**；若同步的是全新项目，在分节点默认以 `roles: []` 落盘，不会误抢任务。

---

### L5：端到端业务闭环与异常演练

1. **安装仓库合并门禁（推荐在测试仓库先演练）**：
   ```bash
   soloyard setup-repo /path/to/test-repo
   ```
   确认生成 `merge-task.yml`、`merge-gate.mjs`、`merge-finish.mjs` 与 `.agent-fleet/policy.json`。

2. **完整任务闭环**：
   ```bash
   soloyard tasks add --repo owner/test-repo --title "Smoke: add README note" --assignee dev-1 --note "在 README 末尾补充一行测试标记并提交" --json
   ```
   依次确认：
   - 门铃唤醒（或 60s 轮询）触发节点评估；
   - 远端原子创建租约 `refs/claims/<task>`；
   - `bwrap` 沙箱执行并产出日志（`soloyard tasks logs <runId>` 可查看）；
   - 推送分支 `task/<task>-e<epoch>`，触发 GitHub Actions `merge-gate` 校验租约与角色路径后串行合入 `dev`；
   - 任务在看板变为 **已完成**。

3. **异常与维护演练**：
   - **AI 介入与 `409` 防误抢**：对已被租约占用的任务调用 `intervene`（不带 `--force-release`），期望返回 `409` 阻止误抢；带 `--force-release` 后成功抢锁并在 `audit.log`（`GET /api/audit`）看到审计记录；
   - **释放卡死租约**：`soloyard claim release owner/test-repo <taskId>`；
   - **缓存清理预演**：`soloyard gc --dry-run` 确认只列出过期日志/无用镜像而不误删活跃运行。

---

## 6. 常用 CLI 命令速查

```bash
# 初始化与启停
soloyard init                                 # 扫描本机 CLI 与硬件，生成 worker.json
soloyard up                                   # 启动 Worker + Control UI (127.0.0.1:4310)
soloyard run [--dry-run]                      # 仅启动 Worker（--dry-run 只打印决策）
soloyard ui [--port 4310]                     # 仅启动 Control UI
soloyard install [--no-start]                 # 注册开机自启后台服务
soloyard uninstall                            # 移除开机自启后台服务

# 体检与日志
soloyard status [--json]                      # 查看配置概况
soloyard doctor [--smoke] [--json]            # L1/L2/L3 自动体检与冒烟实测
soloyard logs [runId] [-f] [--json]           # 查看或实时跟踪运行日志

# 派单、介入与租约
soloyard tasks list [--json]                  # 列出任务
soloyard tasks add --repo o/r --title "..." [--assignee dev-1] [--depends 1,2] [--dry-run] --json
soloyard tasks intervene --repo o/r --task 2 --cli doubao --instruction "..." [--force-release] [--dry-run] --json
soloyard claim release <repo> <taskId>        # 手动释放卡死租约

# AI 客户端集成与多机中继
soloyard setup-agent [--dry-run] [--print]    # 自动写入 SKILL.md 与 MCP 配置
soloyard mcp [--url URL]                      # 启动 stdio MCP Server
soloyard setup-relay [--url URL]              # 初始化零信任中继配置
soloyard relay-node add <nodeId> [--url URL]  # 在云服务器新增节点 Token 并输出 join 命令
soloyard join <url> <token> [--pc id]         # 一键接入已有 bell-relay
soloyard setup-repo <repo-dir> [--branch <分支>] [--force]  # 安装服务端 Actions 合并门禁模板；改过的旧文件要加 --force 才换，会先备份

# 升级、迁移与维护
soloyard migrate --from-poll <dir>            # 只读预览并转换旧版 poll.mjs 配置
soloyard projects export [--repo R] [--out F]  # 导出项目设置（不含密钥和本机路径）
soloyard projects import <F> [--overwrite]     # 导入；缺的 AI 工具用 --tool 岗位=工具 换
soloyard projects move --repo R --to 电脑       # 先在目标加好并读得到仓库，再从原电脑移除
soloyard gc [--days 14] [--keep 200] [--dry-run]  # 清理过期运行日志与维护 Git 镜像
soloyard upgrade [--dry-run]                  # worktree 语法与 doctor 校验后安全升级
```

---

## 7. 常见问题排错清单（Troubleshooting）

| 现象 | 常见原因 | 处理办法 |
|---|---|---|
| `systemctl --user` 报 `Failed to connect to user scope bus` | 非登录 shell 缺少 `XDG_RUNTIME_DIR` | 先执行 `export XDG_RUNTIME_DIR=/run/user/$(id -u)` 再运行 `soloyard install` 或重启服务 |
| 门铃一直 `INIT` / `curl` 返回 `403` | 云端 Nginx GeoIP 拦截了海外或代理出口的门铃路径 | 在 GeoIP 规则里放行 `^/bell/(gh-hook|events|ack|rpc|rpc-reply)$` 后执行 `nginx -t && systemctl reload nginx` |
| `copilot` 冒烟退出码 `127` | 命中 VS Code 自带占位脚本 `/usr/share/code/bin/copilot-shim/copilot` | 确认已升级到含 `copilot-shim` 过滤的版本，并安装真实 `@github/copilot` CLI（如 `~/.npm-global/bin/copilot`）后重新扫描 |
| `doubao` 报 `[RuntimeLock]` 锁冲突 | `doubao` 为单实例 CLI，不支持同机并发 | 确保适配器 `maxConcurrent: 1`，不要同时手动执行多个冒烟测试 |
| 虚拟机主节点直连内网 IP 超时（0ms 拒绝） | 虚拟机用户态 NAT（如 Lima VM）默认拦截 RFC1918 私网 IP | 改用 **☁️ 云中继配对（`relay://`）**，纯出站 HTTPS 即可穿透 |
| 个别地区访问云中继偶发 TLS 超时 | 跨境公网线路短暂波动 | 节点会自动重连 SSE；可对比直连 GitHub / 国内站点确认是否为单跳线路波动，或检查服务器 `fail2ban` / Nginx 日志 |
| 严格模式 PR 报错 `Invalid envelope signature` | 配了 GitHub Actions `ENVELOPE_HMAC_SECRET`，但 Worker `worker.json` 没配相同值（fail-closed） | 在 Worker `worker.json` 配置同名 `envelopeHmacSecret`（或环境变量），确保两边一致 |
| 同步项目后分节点不自动领活 | 新项目默认以 `roles: []` 同步，避免误抢重活 | 切到分节点视角 → 项目「设置」→ 添加对应岗位并保存 |
| `bwrap` 沙箱内 CLI 报 `EROFS` 只读错误 | CLI 尝试向 `~/.<tool>` 或 `~/.local/share` 写入配置/日志，不在白名单 | 在 `worker.json` 的 `sandboxExtraConfigDirs` / `sandboxExtraShareDirs` 或适配器 `configDirs` / `shareDirs` 补充目录 |
| Windows / macOS 提示 `env-only` | 原生系统无 `bwrap` OS 级文件系统沙箱 | 属正常诚实提示；高敏/生产仓库建议在 **WSL2 (Ubuntu) + `bubblewrap`** 或专用低权限系统账号下运行 |
| 浏览器打开 `/guide` 报 `401 Unauthorized` | 非本机访问缺少 Bearer Token | 仅在本机用 `http://127.0.0.1:4310/guide` 访问，或携带 `Authorization: Bearer <accessToken>` |
