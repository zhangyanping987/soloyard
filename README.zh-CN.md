# Soloyard

[English](README.md) · **简体中文**

**让你已经装好的几个 AI（Codex、Copilot、Gemini、豆包、WorkBuddy 等）像一个团队那样干活**：你说想做到什么，AI 拆成任务，分给合适的岗位去做，另一个 AI 验收，拿不准的才来问你。一台电脑就能用，也能让几台电脑一起干。

适合一个人开公司、做副业、做独立开发的人，不用会编程；也留了专业用户要的全部细节。

### 第一次用，四步

1. **安装**：复制[下面的一行命令](#一行安装自动装依赖--开机自启)运行，装好会自己打开安装向导。不想碰命令的话，把这句话发给你电脑上的 AI 软件（Codex、WorkBuddy、豆包都行）：“照 https://github.com/zhangyanping987/soloyard 的说明，在这台电脑上装好 Soloyard，装好后打开安装向导。”
2. **登录**：在向导里登录 GitHub（免费账号就行，项目存在那里；不想用可以跳过，项目能存在自己电脑上），再登录你有的 AI 工具，至少一个。
3. **选团队**：选一个项目，没有就点“新建一个”，再选团队，例如“一人公司”（负责人、开发、内容运营、美术、调研）。岗位和用哪个 AI 会自动配好，项目也会顺便准备好。
4. **说目标**：点“派任务”，写一句想做到什么，点“让 AI 拆成任务”，看一眼，派出去。之后只看首页最上面的“要你处理”。

> AI 用的是你自己的账号和额度。岗位越多，用得越快；想省就选“一个帮手”。

> Soloyard 以前叫 Agent Fleet，所以文件夹（`~/.agent-fleet`、`.agent-fleet/`）、设置和后台服务里还能看到这个旧名字，是同一个程序。

---

## 给专业用户

面向多台异构物理机（Linux / macOS / Windows 10/11）的**零信任、多 CLI 自治编排与可视化控制台**。

**[三张图看懂 Soloyard](docs/diagrams/README.md)** · 从派活、多机认领到验收，附可离线操作的调度示例。

- **零外部 npm 依赖**：纯 Node.js ESM（本地端兼容 `Node >= 18.15`，中继推荐 `Node 24` 原生 `node:sqlite` WAL）。
- **零信任公网中继**：中继服务器（`bell-relay`）只广播 `{repo, sha}` 变更信号，零 GitHub Token、零源码、零内网 SSH；配合 **5 分钟低频保底巡检** 防止偶发漏掉 Webhook。
- **跨平台同一份程序**：自动检测/安装依赖、自动注册开机自启后台服务、自动识别本机 CLI 与硬件能力（GPU / ComfyUI / Unity）。
- **分层安全执行（诚实边界）**：Linux（已装 `bwrap`）启用 OS 级文件系统沙箱（仅开放任务工作目录可写，`~/.config` 与 `~/.local/share` 采用**显式白名单**遮蔽浏览器配置与凭据，隔离 `.ssh` / `.gnupg` / `.mozilla` / `.pki` / `.config/gh` / `.local/share/keyrings` / 编排配置）；Windows / macOS 目前为 `env-only`（工作目录 + 环境变量脱敏），建议配合 WSL2 或专用低权限账号；全平台配合 GitHub Actions `merge-gate` 服务端强门禁。
- **通用 ACP Agent 协议**：内置零依赖 JSON-RPC 2.0 ACP 客户端（`protocol: "acp"`），让任何支持标准 ACP 协议的第三方/本地 CLI 都能在沙箱内读写文件并执行任务。
- **低门槛、高上限**：新手打开浏览器点按钮即可完成全部配置（内置 **安装向导**、**7 分区统一设置中心**、**`EN` / `中文` 双语切换**及桌面双击启动器 `scripts/Soloyard.bat` / `scripts/Soloyard.command`）；专业用户支持 `--json`、`--dry-run`、JSON Schema 与 `/metrics`。
- **v0.2.0 生产护栏与可观测性**：内置死循环/无进展/大量删文件熔断与每日运行预算（`run-guard.mjs`）、实时阶段进度与交付证据包（`run-progress.mjs`）、孤儿工作区安全清理（跳过脏目录与 `-advice`）、可插拔沙箱后端（`auto` / `bwrap` / `container` / `env-only`）、AI 历史质量评分与可复用 Skills，以及中继隧道 E2EE + gzip 压缩（典型 3 节点轮询流量降低 ~81%）。
- **可选实验性能力（默认关闭）**：
  - **Codex 额度恢复自动续接（`quotaPolicy.resumeCodex`，默认 `false`）**：确认额度耗尽时无损保留暂存/未暂存/未跟踪改动、远端占用挂起为 `quota_wait`，在二次验证同账号/同工作区/同模型新鲜额度恢复后按原线程 UUID 续接；遇超时、身份变化、工作区替换或配置变更均 fail-closed 转人工保护。
  - **可选 Auto 智能路由（`autoRouting.enabled`，默认 `false`）**：纯函数零 I/O 确定性评分（`worker/lib/auto-router.mjs`），绝不覆盖显式 `task → role → project → cli` 模型或续接锁定；跨机同已验证账号按保守最小余量去重（绝不相加）；隔离岗位专属 `role.cliHome` 状态与冷却；提供只读 `GET /api/routing/preview` 与 `GET /api/routing/snapshots`。
- **现在的限制**：
  - 这是早期版本，每天在作者自己的四台电脑（Linux 和 Windows）上用，别的环境可能有问题。
  - 上面两个试验功能还没有经过真实的“额度用完再恢复”；Auto 智能路由只能通过直连读到别的电脑的额度，经云服务器中转的读不到。
  - macOS 只通过了自动测试，没有在真的苹果电脑上试过。
  - Windows 和 macOS 没有文件隔离，AI 能碰到项目以外的文件，见 [SECURITY.md](SECURITY.md)。

---

> **快速入口**：完整使用与 L0–L5 分层测试验收手册见 **[docs/USER_AND_TEST_MANUAL.md](docs/USER_AND_TEST_MANUAL.md)**；服务启动后也可直接打开网页版 **`http://127.0.0.1:4310/guide`**（内置交互拓扑图、在线自检与可勾选测试清单）。

## 需求背景与设计思路

在多台硬件各异的电脑上同时协作多种 AI CLI 时，常见痛点是：**沟通碎片化、配置门槛高、多机撞车/重活打满内存、安全边界不清及长期运行堆积垃圾**。Soloyard 围绕四个核心原则设计（完整说明与取舍见 [docs/DESIGN.md](docs/DESIGN.md)）：

1. **四层管理对话模型**：`老板 ↔ 总经理 / 项目负责人 → 通用资源调度执行池`。平时只需和总经理（跨项目全局视角）或各项目负责人（单仓库隔离视角，服务端硬拦截越权操作）对话，不必逐个指挥执行员工；异常时保留「AI 介入」点对点接管逃生舱。
2. **通用声明式资源调度**：零机器名硬编码，通过节点自动能力标签（`os:*`、`gpu`、`ram:high`、`sandbox:bwrap`、`comfyui`、`unity`）、互斥资源槽位（`heavy`/`unity`/`exclusiveResources`）、任务标签（`需:`/`占:`/`节点:`）与适配器 `maxConcurrent` 实现跨机合理分工与防冲突。
3. **零信任与诚实安全边界**：公网 `bell-relay` 零源码、零 Token、零内网 SSH；Git 远端原子 CAS 租约（`refs/claims/*` + Fencing `epoch`）配合服务端 Actions 强门禁防僵尸分支；Linux 启用 `bwrap` 白名单沙箱，Windows/macOS 如实标注 `env-only` 并给出加固建议。
4. **零依赖、模块化与长期可维护**：纯 Node.js ESM（免 `npm install`）、零构建拆分前端、纯函数核心模块（`scheduler`/`config-store`/`roles`）、MCP + Skill 双入口以及 12 小时自动日志/镜像维护（`soloyard gc`）。

---

## 一行安装（自动装依赖 + 开机自启）

安装脚本默认做**精简基础安装**：只检测/补齐 **Node.js LTS（`>= 18.15`，便携版 `22.14.0`，支持 `npmmirror.com` 镜像回退）** 和 **Git（`>= 2.37`）**，注册开机自启并接入外部 AI MCP/Skill。**可选工具**（`git-lfs`、`gh`、`ripgrep`）、**AI CLI 插件**、**自定义插件（JSON 或 `https://` 下载）**均可在安装向导（`http://127.0.0.1:4310/guide`）和「设置中心 → 自动化与工具」里按需点击下载安装或开启；如需安装脚本一次性全装，可传入 `--with-tools` / `--with-self-check` / `--full`（Windows 对应 `-WithTools` / `-WithSelfCheck` / `-Full`）。

### Linux / macOS（本机工作节点）

```bash
curl -fsSL https://raw.githubusercontent.com/zhangyanping987/soloyard/main/scripts/install.sh | bash
```

- 自动免 `sudo` 安装便携版 Node.js 到 `~/.local/node`（若已有 `>= 18.15` 则直接复用），并固定写入启动器 `~/.local/bin/soloyard`。
- 自动注册开机自启（Linux `systemd --user` / macOS `launchd`）；若在无 systemd 容器中可手动运行 `soloyard up`。

### Windows PowerShell（本机工作节点，免管理员）

```powershell
irm https://raw.githubusercontent.com/zhangyanping987/soloyard/main/scripts/install.ps1 | iex
```

- 优先通过 `winget --scope user` 安装 Node.js LTS 与 Git；无 `winget` 时自动下载便携版 Node.js zip 到 `%USERPROFILE%\.local\node`（支持 `npmmirror.com` 回退），并写入用户 `PATH`。
- 通过启动目录隐藏脚本 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\AgentFleetWorker.vbs` 实现**零管理员权限**开机自启。

### 云服务器（零信任哑中继 `bell-relay`）

```bash
curl -fsSL https://raw.githubusercontent.com/zhangyanping987/soloyard/main/scripts/install.sh | bash -s -- relay
```

执行完会生成并打印：
1. 随机生成的 HMAC `WEBHOOK_SECRET`、`STATUS_TOKEN` 与各节点 Bearer `NODE_TOKENS`；
2. `systemd` 低权限服务安装命令（内存上限 128 MB）及 Nginx HTTPS 反代模板（含 `proxy_buffering off`）；
3. 各台电脑可直接粘贴使用的 `soloyard join` 接入命令。

### 新电脑一键接入现有中继

```bash
curl -fsSL https://raw.githubusercontent.com/zhangyanping987/soloyard/main/scripts/install.sh | bash -s -- join https://relay.example.com/bell <NODE_TOKEN> --pc <节点名>
```

安装完成后直接打开浏览器访问：

```
http://127.0.0.1:4310
```

---

## Web 控制台（Control UI）核心能力

所有日常操作均可直接在 `http://127.0.0.1:4310` 完成，无需手改配置：

### 1. 智能 GitHub 登录
- **自动识别本机 Git 凭据**：通过非交互式 `git credential fill` 自动识别系统已登录态（如 Windows Git Credential Manager），实现零点击登录与仓库拉取。
- **一键弹出授权码登录**：已安装 `gh` 时，未登录状态下点「登录 GitHub」会自动发起设备码授权、自动复制验证码并弹出 GitHub 授权页。
- **粘贴 Token 自动登录**：提供一键打开已预选 `repo, workflow` 权限的 Token 生成页，粘贴 `ghp_` / `github_pat_` 即自动验证登录；私有库在无 `credential.helper` 的 Linux 主机上也可通过宿主机 `.github-token` 自动完成 `clone/fetch/push`（CLI 沙箱内完全隔离）。
- **多机总控一键同步**：在已登录的主控机可通过 `POST /api/peers/sync-github`（仅限本机调用，走配对后的局域网 / Tailscale Bearer 通道，不经过公网中继）一键把登录态同步至其他已配对节点。

### 2. AI 工具（CLI）管理与实测状态
- **插件**：每个 AI 一个 JSON 文件（怎么认出、怎么装、登录、读额度），安装向导里勾选要的功能，先列出权限、同意了才开。加新 AI 或改旧的都不用动程序，见 [docs/PLUGINS.md](docs/PLUGINS.md)。
- **7 个内置适配器**：`codex`、`gemini`、`copilot`、`opencode`、`aider`、`doubao`、`agy`（已彻底移除全部 Claude Code 集成与额度探测，且 `bwrap` 沙箱永久遮蔽 `~/.claude` 与 `~/.claude.json`）。
- **本地第三方 CLI 被动发现**：自动检测本机已安装的 `workbuddy`、`codebuddy`、`grok`（Grok Build）、`cursor-agent`（Grok Build 的旧命令，原 Cursor）、`qwen`、`kimi`，点击「一键接入」写入本地 `my-adapters/*.json`。
- **通用 ACP 协议支持**：自定义 CLI 可选择 `标准 ACP Agent 协议（protocol: "acp"）`，让仅在 ACP 模式下提供工具调用的 CLI（如 `workbuddy acp`）在 `bwrap` 沙箱内完整读写文件与执行测试。
- **一键登录 & 密钥管理**：URL / 设备码自动在新标签页弹出（带 `NO_OPEN_BROWSER=1` 防重复弹窗），豆包自动渲染扫码二维码 PNG；API Key 以 `0600` 权限保存在本机 `<dataDir>/.cli-env.json`，不回传前端。
- **L3 冒烟实测与持久化展示**：支持单个「测试能不能用」与顺序「全部测试」，结果持久化至 `<dataDir>/cli-smoke.json`，并在弹窗、首页底部“AI 和额度”栏、项目岗位下拉框和多机节点卡片上实时显示 **`可写代码` / `仅对话` / `额度受限` / `未登录` / `异常退出`**，按可用度自动排序。

- **说目标，AI 拆任务**：派任务窗口写一句目标，主控电脑上的 AI 看过项目后拆成最多 8 条，写好岗位、先后和怎样算做好；你改完点一下才派出去（`POST /api/goal`）。
- **团队模板**：一人公司、一个帮手、小开发组、完整团队，按这台电脑装了哪些 AI 自动分配，验收的和写代码的尽量不是同一个；自己配好的岗位能存成模板（`teamTemplates`）。
- **一键准备项目**：加项目时补上工作分支、任务表和检查规则，已有的不改；没有项目可以直接新建一个私有的。
- **先选搭配，步骤跟着变**：安装第一步按你的情况选一种，也可以自己搭；以后在设置里随时能换。

  | 搭配 | 花钱吗 | 多久收到新任务 | 谁测试并合并 |
  |---|---|---|---|
  | 只有一台电脑 | 免费 | 马上 | 这台电脑 |
  | 几台电脑，在同一个网络里 | 免费 | 几秒（主电脑直接通知） | 主电脑 |
  | 几台电脑，在不同地方 | 要一台云服务器 | 几秒 | 主电脑 |
  | 主电脑不常开着 | 云服务器 + GitHub 额度 | 几秒 | GitHub |

  直接推到 GitHub、没经过主电脑的改动，在前两种搭配里最多等一分钟左右。
- **项目可以不放 GitHub**：新建项目时选“存在这台电脑”，不用 GitHub 账号；已有的项目在项目设置里点一下就能搬到自己的电脑，也能搬回去。别的电脑通过局域网或加密通道来取，云服务器只转发、看不到内容。存放的那台要一直开着；从 GitHub 搬来的会每小时备份回去，其余的用“下载全部文件”自己留一份。云端运行的 AI（如 Grok Bot）读不到这样的项目。要在别处看代码：`soloyard clone <项目>`。
- **合并方式二选一**：默认由你自己的主电脑测试并合并，免费、不用绑卡，电脑要开着；也可以选 GitHub，电脑关了也能合并，私有项目会用掉每月的免费额度。GitHub 额度用完时主电脑会自动接手。安装向导、加项目、项目设置里都能选。
- **模型和思考强度点选**：每天问一次各家工具有哪些模型、什么版本（不花额度），在工具、岗位、任务三处都能选；工具不支持的强度会用它自己的默认并写进日志。
- **看改动、逐行写意见**：任务详情里能看它改了什么，点一行写意见，一起打回返工。
- **开工前准备**：项目可以填一条命令（如 `npm ci`），依赖变了才重新跑；没跑成会告诉 AI 去处理。
- **有事弹出来提醒**：网页开着时，有新的要你处理会弹通知，没看过的有蓝点。
- **按已装软件推荐命令行**：从系统菜单认出这台电脑装了哪些 AI 软件（Grok Build、豆包、WorkBuddy、Codex、GitHub Copilot（含 VS Code 里的）、Antigravity），缺命令行的在首页电脑卡片和“AI 工具”里推荐安装，装完自动接入，只剩登录。也可以用 `soloyard env` 看、`soloyard env install-cli <名字>` 装。
- **干活的 AI 能提问**：要求矛盾、缺关键信息时，AI 把问题和选项写出来先停下，不瞎猜；先由 `lead` 回答，定不了交 `gm`，再定不了标“等你回答”，网页上点选项就行，答完它接着做。每个任务最多问 3 次。
- **返工接着原来的会话**：被打回、提问得到回答、额度中途用完再开工时，同一岗位会续接上次的 AI 会话，并放回没合并的改动，不从头再来。支持 Copilot、豆包、Grok Build（`cursor-agent`）和 ACP 工具（如 WorkBuddy）；自定义工具可在 `my-adapters/*.json` 写 `resumeArgs`、`newSessionArgs`。
- **新手和专业人员都好用**：要你管的事集中在首页最上面的“要你处理”，提问可以直接点选项回答；简略模式只说人话，详细模式多显示模型、运行编号和每台电脑；列表可排序，Ctrl K 能搜任务，按 ? 看帮助和快捷键。
- **Grok Bot 用网址触发接入**：它没有官方命令行，在“AI 工具”里点“接入”，按三步填好网址和密钥就能当员工。派活时把起点放到 `handoff/*` 临时分支再叫它，它推回来后照常检查、验收、合并，临时分支随后删除；90 分钟没交活会标卡住并说明原因。
- **报错一键处理**：网页上的报错和提醒旁边都有按钮，能直接解决的打开对应窗口（登录、安装、连接、额度、更新），其余点“让 AI 处理”：在一台有可用 AI 的电脑上查原因，给出一键修复或步骤；AI 解决不了的归到“⋯ → 设置中心 → 通知与汇报 → 问题反馈”交给总经理（MCP `fleet_ops` 的 `feedback`）。AI 只在程序代码的拷贝里工作，改法要总经理检查后才用；报错内容会先去掉密钥、邮箱和 IP。
- **基础工具与 AI 自查**：安装脚本会把缺的 Git LFS、`gh`、ripgrep 装到 `~/.local/bin`（官方发布页、固定版本、核对 SHA-256、不用管理员权限），再让这台电脑上已有的 AI 各自查一遍能做什么、缺什么。之后可用 `soloyard env install`、`soloyard self-check` 或控制台“AI 工具”弹窗重做；运行命令和看图两项由程序核对，不只听 AI 说。

### 3. 外部 MCP 管理层总控、身份分工与通用资源调度
管理层**不绑定任何特定客户端**：任意支持 MCP 的外部客户端（Codex / Gemini / Copilot / Antigravity / Cursor 等）接入 `soloyard mcp`后，即可担任**总经理（全局）**或**项目负责人（单仓）**；Web 控制台专注作为**任务 & 人物看板、高敏授权与运维面板**（无内置对话弹窗）：
- **四层身份体系（支持 MCP `fleet_roles` 动态管理）**：`老板（用户） → 总经理（全局唯一决策会话约定） / 项目负责人（每仓一个） → 通用资源调度执行池（dev / frontend / art / research / qa）`。
- **AI 验收**：项目里有 `lead`（项目负责人）岗位时，任务合并后由它在隔离副本里看改动、跑测试并写结论（通过 / 打回 / 拿不准 / 要用户定）；拿不准的交给 `gm`（总经理）岗位，还定不了才标“要用户定”。没交出结论或没写检查了什么都不算通过；同一任务打回 2 次后往上交；负责人不验自己做的任务。`worker.json` 设 `"aiReview": false` 关闭。
- **MCP Agent 操作 vs Web 人工操作分工**：

  | 归属 | 操作范围 |
  |---|---|
  | **外部 MCP Agent** | 全局/单仓状态与日志（`fleet_overview`/`fleet_tasks`/`fleet_task_logs`/`fleet_doctor`）、身份与角色分工（`fleet_roles`/`fleet_upsert_project`/`fleet_remove_project`/`fleet_sync_projects`）、任务派发与介入（`fleet_task_add` 串行+rebase 重试+`idempotencyKey`、`fleet_intervene`、`fleet_release_claim`）、验收与挑图（`fleet_task_review`，`selected` 写明选用的图）、日常控制与维护（`fleet_pause_resume`/`fleet_resync`/`fleet_cli_toggle`/`fleet_smoke_cli`/`fleet_accounts` 查询与切号/`fleet_ops` 审计/GC/批量同步 GitHub） |
  | **只能你自己在网页 / 终端操作** | GitHub 和 AI 工具的登录与扫码、填 API 密钥、删除账号、生成或更换配对码、云服务器设置 |

- **全路径 `disabledClis` 风控隔离**：配置 `"disabledClis": ["claude"]` 后，自动调度、`doctor`（跳过版本探测与烟测）、`smokeTestCli`、`interveneTask`、`checkAccount`、`startCliLogin` 全路径拒绝启动；Web CLI 列表与 `/guide` 默认隐藏已禁用 CLI（保留折叠「显示已禁用的 CLI」排查开关），`bwrap` 自动遮蔽其登录目录。**禁用执行 CLI 不影响将同名客户端作为外部 MCP 客户端接入。**
- **通用声明式资源与任务调度（`worker/lib/scheduler.mjs`）**：
  - 任务表 `plan.md` 备注列支持通用标签：`需:gpu,comfyui`（能力门槛）、`占:heavy` 或 `占:gpu:1`（互斥/资源槽位）、`节点:xxx`（指定目标机器）。
  - 节点体检自动生成环境能力标签（`os:<platform>`、`gpu`、`ram:high`、`sandbox:bwrap`、`comfyui`、`unity`、`lfs`），并按硬件自动推荐初始槽位（`recommendSlotsForHardware`）。
  - 适配器支持 `maxConcurrent`（例如 `doubao` 设 `maxConcurrent: 1` 防单实例 `[RuntimeLock]` 冲突）；同角色多机并行池（`并行A`）按 `claim.pc` 区分，不再互相阻塞。
- **并发、幂等与协同审计**：
  - `fleet_task_add` / `POST /api/tasks/add` 按仓库串行加锁，遇 Git `non-fast-forward` 自动拉取并重算任务号重试（最多 4 次），支持 `idempotencyKey` 防止重试产生重复任务。
  - `worker` 节点在服务端拒绝管理层写接口（派单、项目/GitHub 同步、管理层写配置），决策操作统一经主节点（Hub）或单机主节点发起。
  - `dispatchedBy` 属协同标识（非密码学硬权限隔离）；`forceRelease` 经 MCP 调用时**必须填写 `reason`**，并连同 `operator`、`previousHolder`、`previousEpoch` 写入 `<dataDir>/audit.log`。
- **可视化人物看板与纯看板模式（HQ Mode）**：首页顶部项目卡片展示待做/正在做/待拍板/阻塞数、实时在岗与已配置岗位芯片（点击卡片即过滤看板）；指挥部节点支持**纯看板模式（`roles: []`）**与中文简称 **`displayName`**，并提供 **「复制总经理引导词 (MCP)」/「复制负责人引导词 (MCP)」**。

### 4. 多机总控台（主节点 + 分节点，零信任云中继隧道 / 局域网直连）
完整分步教程见 **[docs/MULTI_NODE_GUIDE.md](docs/MULTI_NODE_GUIDE.md)**（单设备模式时本机同时承担主节点与分节点）：
1. **通过云服务器配对（电脑在不同地方）**：两台电脑连同一个 `bell-relay` 后，在要添加的电脑上点 **「电脑 → 生成配对码」**，复制 `fleet-peer://relay://…` 粘贴到主电脑即可。全程 AES-256-GCM 端到端加密，云端只转发密文。
2. **局域网直连（免费，电脑在同一个网络）**：在安装向导里点「生成配对码」会自动开启并重启；主电脑发现项目有变化就直接通知它们。也可以在控制台里手动开：同内网或 Tailscale 环境下可展开「局域网 / Tailscale 直连」开启 `0.0.0.0` 并粘贴 `fleet-peer://http://...`。
3. **加项目自动同步**：主电脑加项目时默认勾选 **「同时加到其他已连接的电脑上」**（不改动对方已有岗位）；之后也可以在「电脑」里一键同步，或调用 `fleet_sync_projects`。
4. **云端一键加节点**：在云服务器运行 `soloyard relay-node add <节点名> --url https://relay.example.com/bell`，免手改 `relay.env` JSON。

### 5. 安全升级、长期维护与网络容灾
- **一键安全升级**：先在临时 `git worktree` 中对全部 `.mjs` 文件做语法检查并运行 `doctor` 自检，通过后再切换版本、自动重启服务并轮询 `/healthz` 自动刷新网页（同步刷新本机已安装的 `SKILL.md`）。
- **长期无人值守维护**：每 12 小时（启动 30 秒后首次）自动清理过期运行日志、轮转 `audit.log` 并维护 bare Git 镜像；也可手动运行 `soloyard gc`。
- **GitHub 备用 IP 自动容灾**：内置 `SPARE_GITHUB_IPS` 竞速探测与 10 分钟可用 IP 缓存，`clone` / `fetch` / `tryClaim` / `renewClaim` / `releaseClaim` / `push` 在默认 DNS 丢包时自动快速切换备用线路。

---

## Agent 友好与一键接入（MCP + Skill + AGENTS.md）

`soloyard` 同时面向**人类用户**与**外部 AI Agent**（Antigravity / Codex / Cursor / Copilot 等）：

- **一键自动集成（安装脚本会自动执行）**：
  ```bash
  soloyard setup-agent            # 自动把 SKILL.md 与 mcpServers["agent-fleet"] 安全合并到本机已检测 AI 客户端
  soloyard setup-agent --dry-run  # 仅预览将修改的路径
  soloyard setup-agent --print    # 只打印标准 MCP JSON 片段（方便手动粘贴）
  ```
- **零依赖 stdio MCP Server**：`soloyard mcp` 覆盖 `fleet_overview`、`fleet_tasks`、`fleet_doctor`、`fleet_smoke_cli`、`fleet_resync`、`fleet_pause_resume`、`fleet_release_claim`、`fleet_task_logs`、`fleet_upsert_project`、`fleet_remove_project`、`fleet_sync_projects`、`fleet_task_add`（支持 `parallelGroup`/`needs`/`slots`/`targetNode`/`dispatchedBy`/`idempotencyKey`）、`fleet_intervene`（`forceRelease` 须填 `reason`）、`fleet_roles`（身份预设/岗位分配/节点角色）、`fleet_cli_toggle`、`fleet_accounts`（列表/查额度/切号）、`fleet_task_review`（验收/打回/挑图）、`fleet_ops`（审计/GC/批量同步 GitHub/读配置）。
- **自由角色分配与「自己 AI 介入」**：项目配置支持一键角色模板（研发 / 前端 / 美术 ComfyUI / 测试 / 调研架构）及别名、备用 AI、专属提示词、验收命令与硬件要求；任务抽屉支持直接指定任意 AI 注入高优先级指导介入接管，或一键复制完整上下文给外部 AI 介入。
- **面向 Agent 的任务派单 CLI**：
  ```bash
  soloyard tasks list --json
  soloyard tasks add --repo owner/repo --title "新增功能" --assignee dev-1 --note "详细说明" [--depends 1,2 [--depends-accepted]] [--dry-run] --json
  soloyard tasks intervene --repo owner/repo --task 2 --cli doubao --instruction "修正边界并重跑测试" [--force-release] [--dry-run] --json
  soloyard tasks logs <runId> --json
  ```
- **仓库级 AI 说明文件**：根目录内置 [AGENTS.md](AGENTS.md)、[llms.txt](llms.txt) 与便携式 [skills/agent-fleet/SKILL.md](skills/agent-fleet/SKILL.md)；Worker 派发任务时也会自动读取目标仓库的 `AGENTS.md` / `CLAUDE.md` 与任务备注。

---

## 三级渐进式使用

| 级别 | 耗时 | 方式 | 获得能力 |
|---|---|---|---|
| **L0 个人极简** | 3 分钟 | 一键安装脚本 → 打开 `http://127.0.0.1:4310` | 自动扫出 CLI，每分钟用 Git 看一次有没有变化，网页配置项目与岗位 |
| **L1 多机实时** | +10 分钟 | 云端 `soloyard setup-relay` → 各机 `join` → 网页「电脑」里配对 | 秒级零信任 SSE 唤醒 + 后置 ACK + 5 分钟保底巡检 + 多机统一总控 |
| **L2 团队安全** | +10 分钟 | `soloyard setup-repo <仓库目录>` 并配置 GitHub Webhook | 安装 `merge-task.yml`、`merge-gate.mjs`、`merge-finish.mjs`、`.agent-fleet/policy.json`，服务端硬锁 `dev`/`main` |

---

## 安全与架构要点

1. **零信任中继（`relay/bell-relay.mjs`）**：仅验证 GitHub Webhook HMAC 签名并广播 `{repo, sha, seq}`；支持 SQLite WAL（Node 24 原生）与纯 JS JSON-WAL 回退；客户端仅在任务拉取/评估完成后才发送 `POST /ack`。
2. **分布式租约与防撞车**：通过 Git 远端原子 CAS `refs/claims/<task>` 抢占任务并递增 Fencing Token `epoch`；运行时每 5 分钟续约、每 1 分钟上报 `touchedFiles` 做冲突预警；`env_error`/`aborted` 不推 `task/*` 分支（零 Actions 消耗）。
3. **跨平台进程级隔离（诚实边界）**：

   | 平台 / 环境 | 实际隔离级别 | 说明与建议 |
   |---|---|---|
   | **Linux + `bubblewrap`** | `bwrap`（OS 级文件系统沙箱） | 根文件系统只读；`~/.config` 与 `~/.local/share` 使用 `--tmpfs` 遮蔽后**仅按白名单绑定**已知 CLI 目录（可通过 `worker.json` 的 `sandboxExtraConfigDirs` / `sandboxExtraShareDirs` 或自定义适配器 `configDirs` / `shareDirs` 扩展；`keyrings` 永远遮蔽）；隔离 `.ssh` / `.gnupg` / `.mozilla` / `.pki` / `.config/gh` / `.local/share/keyrings` / `.agent-fleet` / `.github-token`；保留 `$XDG_RUNTIME_DIR/bus` 以兼容桌面类 CLI。 |
   | **Windows WSL2 + `bubblewrap`** | `bwrap`（OS 级文件系统沙箱） | `doctor` 自动识别 `runtimeEnv: "wsl2"` 并追加能力标签 `os:wsl2`；装好 `bubblewrap` 后与原生 Linux 隔离级别一致。 |
   | **Linux（未装 `bwrap` / 无 userns）** | `env-only` | 仅限定 `cwd` 与 `sanitizeEnv` 环境变量脱敏；执行 `sudo apt install -y bubblewrap` 即可开启强隔离。 |
   | **纯 Windows / macOS** | `env-only` | 无 OS 级文件系统沙箱，CLI 继承当前系统用户文件权限；生产/高敏仓库建议走 **WSL2** 或**专用低权限系统账号**。 |

   隔离环境默认看不到显卡；任务标了「显卡」或 ComfyUI（`needs` 含 `gpu`/`comfyui`，或 `slots.gpu`）时，才放行 `/dev/nvidia*`、`/dev/dri`。

   控制台底部“AI 和额度”栏（详细模式）与 `doctor --json`（`environment.sandbox`、`environment.runtimeEnv`、`environment.isWsl`）会如实展示当前节点的隔离模式；`sanitizeEnv` 在全平台严格剥离所有 GitHub / 中继 / `GIT_CONFIG_*` 环境变量。

   #### Windows / WSL2 隔离运行分步指南
   - **方案 A（推荐）：WSL2 (Ubuntu) + `bwrap`**
     1. 管理员 PowerShell 执行 `wsl --install -d Ubuntu`，重启后初始化 Linux 用户。
     2. 在 WSL2 中开启 systemd（编辑 `/etc/wsl.conf` 写入 `[boot]\nsystemd=true`），然后在 PowerShell 执行 `wsl --shutdown` 重启 WSL2。
     3. 在 WSL2 终端安装沙箱并运行一行安装脚本：`sudo apt update && sudo apt install -y bubblewrap && curl -fsSL https://raw.githubusercontent.com/zhangyanping987/soloyard/main/scripts/install.sh | bash`。
     4. 若需从局域网其他电脑管理该节点，请确保 WSL2 使用 `networkingMode=mirrored` 或配合 Tailscale 访问 `4310` 端口。
   - **方案 B：原生 Windows 专用低权限账号**
     1. 新建标准（非管理员）Windows 用户专门跑 Worker 与 AI CLI，仅授予任务工作目录读写权限，不存放个人浏览器密码或主 SSH 私钥。
     2. 在该账号下运行 `scripts/install.ps1`，避免主账号桌面文件暴露给 `env-only` CLI 子进程。

### 重要声明：不支持 Claude Code 及账号风控免责声明

- **已彻底移除全部 Claude Code 集成**：本项目不提供 Claude Code 执行适配器或内置插件，不读取 `~/.claude/.credentials.json`，不请求 `/api/oauth/usage` 等非公开额度接口；`soloyard setup-agent` 也不会自动检测、读取或写入 `~/.claude` 与 `~/.claude.json`。
- **原因说明**：Anthropic 消费级订阅（Pro / Max）条款禁止将订阅 OAuth 凭据用于第三方自动化编排或非官方额度探测，存在较高的永久封号风险。
- **沙箱永久隔离**：在 Linux / WSL2 + `bubblewrap` 环境下，`~/.claude`、`~/.claude.json`、`~/.config/claude`、`~/.local/share/claude` 会被永久遮蔽，确保任何子进程都无法访问宿主机 Claude 登录态。
- **免责声明**：多账号（`multiAccount`）、自动切号（`autoFailover`）、Codex 额度续接（`quotaPolicy.resumeCodex`）与 Auto 智能路由（`autoRouting.enabled`）默认均为 `false`。请遵守各 AI 平台服务条款，切勿通过自定义插件将消费级订阅账号用于违规自动化或绕过限额；因违反第三方平台条款导致的账号封禁、限制或损失，由使用者自行承担，Soloyard 及其作者不承担责任。

   #### 共享登录态环境安全部署建议
   在多节点或共享出口 IP 的敏感环境中，建议按「**不调用、不复用、不绕限额**」三步配置：
   1. **禁用高风控 CLI 并自动遮蔽凭据**：如需额外禁用某个 CLI，可在 `worker.json` 中设置 `"disabledClis": ["<cli>"]`。`runner` / `scheduler` 会停止调用它，同时 Linux `bwrap` 沙箱会自动遮蔽其登录目录；如需额外遮蔽目录，可配 `sandboxHideDirs: [".some-dir"]`。
   2. **严禁跨机复制登录态**：不要将同一份登录目录复制到多台物理机并发跑 Worker；不复用宿主登录态时，可先在「⋯ → 设置中心 → AI 软件与模型」打开“多账号”（`multiAccount`，默认 `false`），再为合规 CLI 创建隔离账号（`<dataDir>/accounts/<cli>/<id>`）。
   3. **谨慎使用自动切号与并发**：`autoFailover`、`quotaPolicy.resumeCodex` 与 `autoRouting.enabled` 默认值均为 **`false`**（仅人工切号；仅推荐在合规多账号 / API Key 池中按需开启，请勿用于绕过个人订阅限额）。高风控节点建议将 `slots.total` 设为 `1`，并通过 `soloyard doctor --json` 的 `billingMode` 确认当前走的是「订阅 / OAuth 登录」还是「API 计费」。

4. **服务端串行合并门禁（强约束）**：
   - `templates/merge-task.yml` 按分支粒度并发（`merge-task-<repo>-<ref>`），避免多机并发推送时 GitHub Actions 静默取消排队任务；配合 8 次带随机退避的 CAS 合并重试确保最终串行入 `dev`。
   - `templates/merge-gate.mjs` 默认**强制要求** `refs/claims/<task>` 活跃租约存在（`requireActiveClaim: true`），严格校验 `epoch`、`task`、`role` 与分支名 `task/<id>-e<epoch>` 一致，彻底防住僵尸分支与未租约直推；`resolveRolePolicy` 支持编号/别名角色（如 `art-1` → `art`、`researcher-1` → `research`）。
   - 默认 `templates/policy.json` 含 `art`、`research`、`qa`、`lead` 边界（不对 `dev`/`frontend` 硬写 `src/**`，避免误杀非 `src/` 目录结构的仓库）。
   - **高敏仓库严格模式（`templates/policy.strict.json`）与 HMAC 验签分步清单**：
     1. 复制 `templates/policy.strict.json` 到目标仓库 `.agent-fleet/policy.json`，**务必按实际仓库目录调整 `roles.dev.allowedPaths`、`roles.frontend.allowedPaths`、`testCommand` 和 `allowedRoles`**。
     2. 在本地 Worker 的 `worker.json` 配置 `envelopeHmacSecret`（或环境变量 `ENVELOPE_HMAC_SECRET`），同时在 GitHub 仓库 `Settings → Secrets and variables → Actions` 添加同名 Secret **`ENVELOPE_HMAC_SECRET`**（值须一致；轮换时两边同步更新）。
     3. **常见坑（FAQ）**：
        - *只配 GitHub Actions Secret 不配 Worker 会怎样？* 门禁会 **fail-closed 全拒**（报错 `Invalid envelope signature`），不会静默放行。
        - *`allowedRoles` 怎么填？* 匹配**精确 role id**（如 `["dev-1", "frontend-1", "qa-1", "art-1", "researcher-1", "lead"]`）；若只写 `"dev"`，而 Worker 配置的岗位 id 是 `"dev-1"`，会被门禁拒绝。
        - *新加了岗位（如 `ops-1`）怎么办？* 岗位里的“可改范围”只写进提示词，真正拦截靠仓库的 `policy.json`，两边要一起改：`allowedRoles` 加 `"ops-1"`，`roles` 加 `"ops": { "allowedPaths": ["deploy/**"] }`。严格模式开着 `requireRolePolicy`，没登记的岗位会被拒绝；普通模式下没登记的岗位只受 `protectedPaths` 限制。
5. **AI 介入真实抢锁与审计留痕**：`interveneTask`（UI / MCP / CLI）在返回前真实校验 `slots`、`needs` 能力与适配器 `maxConcurrent` 并完成 `tryClaim`（租约被占用且未强占时返回 `409`，绝不假成功）；UI 勾选「强制释放旧租约」需二次确认；所有介入、强占、释放租约与 MCP 拦截均写入 `<dataDir>/audit.log`（JSONL，标注 `source: ui | mcp | api`），可在控制台底部「审计日志」或 `GET /api/audit` 只读查看。
6. **优雅关闭与自动同步**：控制台 `close()` 主动清理 SSE 与空闲连接避免 `SIGTERM` 超时；服务启动后 1.5s 非阻塞自动拉取一次，重启即显示最新任务看板；单项目评估按 `repo` 合并缓存并带并发重入保护；远程访问建议仅在局域网或 Tailscale / WireGuard / HTTPS 反代后开启。

---

## 自定义 / 第三方 CLI 扩展

先看 [插件](docs/PLUGINS.md)：能同时管安装、登录和额度。下面是只接一个命令行的老办法，照样能用。

在 `worker.json` 指定的 `customAdaptersDir`（默认 `./my-adapters`，已在 `.gitignore` 中忽略）放入 JSON 文件即可扩展任意 CLI，或在网页「⋯ → 设置中心 → AI 软件与模型 → AI 工具管理」中可视化添加/编辑。

### 方式 A：标准命令行一次性调用（默认 `protocol: "cli"`）

```json
{
  "name": "mycli",
  "displayName": "My CLI",
  "binaries": ["mycli"],
  "args": ["-p", "{prompt}", "--yolo"]
}
```

### 方式 B：标准 ACP Agent 协议（`protocol: "acp"`）

适用于通过 `stdin/stdout` JSON-RPC 2.0 ACP 协议提供本地读写文件与终端工具的 CLI：

```json
{
  "name": "workbuddy",
  "displayName": "WorkBuddy CLI",
  "binaries": ["workbuddy-cli", "workbuddy"],
  "protocol": "acp",
  "args": ["acp"]
}
```

---

## 常用命令（支持 `--json` / `--dry-run`）

```bash
soloyard                               # 显示帮助与命令列表
soloyard init [--force]                # 生成 worker.json；已有配置时不动它
soloyard up                            # 同时启动 Worker 与 Control UI (127.0.0.1:4310)
soloyard run --dry-run                 # 空跑预演，打印调度决策，不做修改
soloyard ui --port 4310                # 仅启动本地/内网 Control UI
soloyard doctor --json                 # L1/L2 体检（路径、版本、登录态、ComfyUI/Unity 探活）
soloyard doctor --smoke                # L3 真实冒烟（算术 + 临时文件写入）
soloyard tasks list|add|review|intervene|logs  # 查询、派任务、验收、换人接手、看日志
soloyard mcp [--url URL]                # 启动零依赖 stdio MCP Server
soloyard setup-agent [--print]         # 一键安装 SKILL.md 并注册 MCP 到本机 AI 客户端
soloyard status --json                 # 查看当前配置概况
soloyard claim release <repo> <task>   # 释放卡死任务租约
soloyard logs [runId] [-f] [--json]    # 查看或实时跟踪运行日志
soloyard gc [--days 14] [--keep 200] [--dry-run]   # 清理过期日志、轮转审计并维护 Git 镜像
soloyard migrate --from-poll <dir>     # 只读预览并转换旧版 poll.mjs 配置
soloyard projects export --out p.json  # 导出项目设置（不含密钥）；import <文件> 导入
soloyard projects move --repo R --to 电脑  # 把项目交给另一台电脑做
soloyard setup-relay [--url URL]       # 生成零信任中继密钥、Nginx 模板与各机 join 命令
soloyard join <url> <token> [--pc id]  # 接入现有 bell-relay
soloyard setup-repo <dir> [--branch <分支>] [--force]  # 必须写明文件夹；默认合并到 dev，没有就用当前分支； 安装 Actions 串行合并门禁与策略模板
soloyard install [--no-start]          # 注册开机自启（systemd --user / launchd / Windows 启动文件夹）
soloyard uninstall                     # 关闭并移除开机自启服务
soloyard upgrade [--dry-run]           # 临时 worktree 语法与 doctor 校验后安全升级
```

---

## 目录结构

```
bin/agent-fleet.mjs        # 统一 CLI 入口
AGENTS.md / llms.txt       # 面向 AI Agent 的仓库说明与索引
CONTRIBUTING.md / LICENSE  # 贡献指南与 MIT 开源协议
docs/DESIGN.md             # 需求背景、四层协作与通用调度设计思路
skills/agent-fleet/        # 便携式 Agent Skill（SKILL.md）
relay/                     # 零信任 bell-relay 中继、SQLite/JSON-WAL 存储与安装脚本
scripts/                   # 跨平台一行安装脚本（install.sh / install.ps1）与 check.mjs 校验脚本
schemas/                   # worker.schema.json / policy.schema.json
templates/                 # GitHub Actions 合并门禁与策略模板（含 policy.strict.json 严格模式模板）
worker/
  mcp-server.mjs           # 零依赖 stdio MCP Server
  adapters/                # 7 个内置 CLI 适配器（已移除 claude；codex 桌面端路径回退、agy --mode auto --no-server）及声明式通用加载器
  lib/                     # scheduler、roles、config-store、maintenance、platform(bwrap)、acp-client、agent-setup、tasks-cli、git-engine、github-auth、cli-auth(含本地登录态复用)、doctor(含过期 need_login 自动清理)、accounts、upgrade 等
  sources/                 # 任务源：plan.md（github-issues 还没做完，不能选）
  tools/                   # 本地能力工具（如 ComfyUI）
  triggers/                # bell-sse（含 5 分钟保底巡检）与 direct（每分钟用 Git 看一次）
  ui/                      # server.mjs / peers-routes.mjs + 拆分前端 web/（index.html / style.css / app.js / guide.html / guide.js）
tests/                     # 单元与集成测试（node:test）
```

---

## 开源与私有分离

- 本仓库**不包含**任何个人密钥、真实 Token、项目任务数据或绕过商业渠道校验的第三方适配器。
- 本地运行配置（`worker.json`、`relay.env`、`my-adapters/`、`my-plugins/`、`.agent-fleet-data/`、`*.db`）均已在 `.gitignore` 中忽略。
- 中继与本地端均提供 `/healthz`（中继另提供 `/status` 与 Prometheus `/metrics`）。

---

## 校验与测试

```bash
npm run check
npm test
```

提交 PR 前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)；安全漏洞请按 [SECURITY.md](SECURITY.md) 私密上报；版本记录见 [CHANGELOG.md](CHANGELOG.md)。

---

## 参考、致谢与第三方声明

Soloyard 采用零外部 npm 依赖独立编写，同时遵循、借鉴或协同使用了以下开放协议、社区约定与开源基础工具，在此一并说明与致谢：

- **开放协议与社区约定**：遵循 [Model Context Protocol (MCP)](https://modelcontextprotocol.io/)、[Agent Client Protocol (ACP)](https://agentclientprotocol.com/)、[`AGENTS.md`](https://agents.md/)、[`llms.txt`](https://llmstxt.org/)，行为准则 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) 改编自 [Contributor Covenant v2.1](https://www.contributor-covenant.org/)。运行熔断、白名单沙箱隔离、声明式插件与可复用 Skills 等设计思路参考了开源 AI 编程代理与沙箱生态的通用实践。
- **开源基础工具**（**未打包或二次分发在本仓库中**，由用户本机安装或经安装向导按需从各自官方发布页下载）：[Node.js](https://nodejs.org/)、[Git](https://git-scm.com/)、[Git LFS](https://git-lfs.com/)、[GitHub CLI (`gh`)](https://cli.github.com/)、[ripgrep](https://github.com/BurntSushi/ripgrep)、[bubblewrap](https://github.com/containers/bubblewrap)，以及中继示例与容器隔离可选的 [Nginx](https://nginx.org/)、Docker / Podman。
- **第三方 AI 工具与商标声明**：Soloyard 不包含也不二次分发任何第三方 AI 客户端或服务（如 Codex、GitHub Copilot、Gemini CLI、OpenCode、Aider、豆包 CLI、WorkBuddy、Grok Build 及各插件对接的第三方工具）。上述所有项目、产品与品牌名称及商标均归各自版权方和所有者所有，遵循其原有开源许可或服务条款，与 Soloyard 无官方隶属或背书关系。

License: [MIT](LICENSE)
