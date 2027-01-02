# Soloyard 需求背景与设计思路

本文记录 **soloyard** 的核心需求、设计取舍与扩展思路，帮助使用者、维护者和外部 AI Agent 快速理解「为什么要这样设计」，避免在后续迭代中破坏关键不变量。

---

## 1. 需求背景与核心痛点

当一个人或小团队同时维护多个项目、拥有多台硬件各异的电脑（如带独立显卡的 Linux 台式机、日常开发的笔记本、Windows 办公机）以及多种 AI CLI 工具（如 `codex`、`doubao`、`workbuddy`、`cursor` 等）时，传统“每个终端手动开一个 AI”很快会遇到 4 类瓶颈：

1. **沟通碎片化**：老板需要记住哪台电脑在跑哪个项目、哪个 CLI 负责哪项任务，反复在多个终端之间切换和传话。
2. **新手配置门槛高**：需要手写复杂 YAML、配置环境变量、记忆各种 CLI 登录与测试命令，或者必须一直开着终端窗口防止进程退出。
3. **多机撞车与资源冲突**：
   - 两台机器同时抢到同一个任务，或在同一份文件上并发改动产生冲突；
   - 出图 / 3D / 视频 / 大型构建等**重活**在同一台电脑并发执行导致显存或内存打满；
   - 存在单实例锁（如 `[RuntimeLock]`）的 CLI 被多个角色同时启动而直接报错退出；
   - 某台机器只有 CPU 却误领了需要 GPU / ComfyUI / Unity 的任务。
4. **安全越界与长期运维衰减**：
   - 把 GitHub Token、源码或 SSH 密钥放在公网中转服务器上风险过高；
   - 给 AI CLI 宿主机全盘权限可能误读 `~/.ssh`、`~/.config/gh`、浏览器凭据，或误推受保护分支；
   - 无人值守长期运行后，日志与镜像无限增长导致磁盘耗尽。

**soloyard** 的目标是构建一个**零外部 npm 依赖、零信任、跨平台、低门槛但高上限**的自治协作框架。

---

## 2. 顶层协作与角色思路

项目采用清晰的**四层协作模型**，兼顾“人类管理效率”与“AI 自主执行自由度”：

```mermaid
flowchart TD
    Boss["老板（用户）"]
    GM["总经理 / 总架构师 (scope: gm)<br/>跨项目架构 · 全局资源 · 节点启停"]
    LeadA["项目A负责人 (scope: lead:repoA)<br/>仅管本项目方案、任务拆解与验收"]
    LeadB["项目B负责人 (scope: lead:repoB)<br/>仅管本项目方案、任务拆解与验收"]
    Pool["通用资源调度执行池 (Worker Pool)<br/>dev / frontend / art / research / qa"]

    Boss <-->|"日常对话 · 拍板决策"| GM
    Boss <-->|"项目跟进 · 方案确认"| LeadA
    Boss <-->|"项目跟进 · 方案确认"| LeadB
    GM -->|"跨项目约束 / 节点调度"| Pool
    LeadA -->|"本项目派单（硬隔离）"| Pool
    LeadB -->|"本项目派单（硬隔离）"| Pool
```

### 为什么「老板只和总经理与项目负责人对话，一般不直接指挥员工」？
- **管理会话**由外部 MCP 客户端保存。总经理和各项目负责人各用一个普通会话，通过 `fleet_*` 查询与派活。云端负责人也可以通过 GitHub 上的 `plan.md` 交接。Web 控制台提供看板、运维和开场口令。
- **降低心智负担**：日常只需关注**全局进度/跨项目取舍**（找总经理）或**单个仓库的方案/卡点/验收**（找项目负责人），遵循「**一件事只由一个人说**」与「**新要求先合并重排未开始任务、不动进行中**」。
- **职责与权限对齐**：
  - **总经理（`gm`）**负责跨项目调度、共用规则和电脑管理。
  - **项目负责人（`lead:<repo>`）**负责本仓库的方案、任务与验收。服务端检查派活和验收的仓库范围，角色标签用于分工，不能代替登录鉴权。
  - **专业执行岗位（`dev` / `frontend` / `art` / `research` / `qa`）**：通过 `buildRolePrompt` 明确注入 `does`（负责什么）、`doesNot`（不做什么）、`allowedScope`（可改范围）与 `SHARED_RED_LINES`（共用红线），把“怎么实现”留给 AI 自主决策，把“结果、红线与验收标准”锁死。
- **保留逃生舱（点对点 AI 介入）**：当某项任务卡死或用户想亲自让指定 AI 接管时，仍可在任务抽屉、CLI 或 MCP 中通过 `interveneTask` 注入高优先级指令接管（真实校验槽位与能力并原子抢锁，写入 `audit.log`）。

### 管理权限如何划分
- 总经理和项目负责人就是任意 MCP 客户端里的普通会话，直接调用 `fleet_*` 工具；系统不再内置对话后台（2026-12 移除，和外部会话重复）。
- 工作电脑拒绝主控专属操作。通过 MCP 强制换人必须说明原因，操作写入 `audit.log`。

### 默认策略 vs 严格策略模板（避免误杀通用仓库）
- 默认 [policy.json](../templates/policy.json) 仅内置结构无关的角色边界（`art`、`research`、`qa`、`lead`），**不在默认模板中对 `dev`/`frontend` 硬写 `src/**`**（以免非 `src/` 目录的仓库装完门禁后全拒）。
- 高敏仓库可使用 [policy.strict.json](../templates/policy.strict.json) 开启 `requireEnvelopeSignature: true`、`verifyMode: "ci_full"`、`allowedRoles` 与按仓库定制的 `dev`/`frontend` 白名单。

---

## 3. 通用资源调度与任务分配思路

为了适应任意数量的电脑、硬件组合和 AI 工具，调度层（`worker/lib/scheduler.mjs`）采用**完全声明式、零机器名硬编码**的设计，将“谁能干什么”与“任务要什么”解耦为 4 个正交维度：

| 维度 | 声明位置 | 作用与机制 |
|---|---|---|
| **1. 能力标签 (`capabilities` / `needs`)** | 节点体检自动生成 + 角色 `needs` + 任务备注 `需:...` / `needs:...` | 自动识别 `os:<platform>`、`gpu`、`ram:high`（≥32GB）、`sandbox:bwrap`、`comfyui`、`unity`、`lfs`；不满足门槛的节点直接跳过，避免无卡机误领渲染任务。 |
| **2. 资源与互斥槽位 (`slots` / `exclusiveResources`)** | 硬件自动推荐 `recommendSlotsForHardware` + 角色 `slots`/`heavy` + 任务备注 `占:...` / `slots:...` | `mergeResourceDemands` 对同一资源键取最大值防重复扣槽；`heavy`、`unity` 及自定义 `config.exclusiveResources` 默认上限为 `1`，保证重活在同一台机器上严格互斥。 |
| **3. 目标节点与跨机并行池 (`targetPc` / `parallelGroup`)** | 任务备注 `节点:...` / `node:...`、`并行A` | 支持在任务级把活固定给某台机器；同时 `pickNextTask` 按 `claim.pc` 判断 `ownRunning`，让不同机器使用相同角色名（如多机都叫 `dev-1`）组成并行执行池而不会互相阻塞。 |
| **4. CLI 并发与故障回退 (`maxConcurrent` / `fallbackClis`)** | 适配器声明 + 角色 `fallbackClis` + 运行期冷却表 | 单实例锁工具（如 `doubao` 设 `maxConcurrent: 1`）在同一台机器最多同时跑 1 个任务；达到上限、被停用、未就绪或处于冷却期时，自动回退至备选 CLI。 |

这一设计同样直接服务于**总经理 / 项目负责人**：`getFleetBriefData` 会并行汇总本机与已配对节点的硬件、能力、槽位和 CLI 实测状态，让管理层 AI 在派单前就能依据真实资源矩阵做决策，并辅以 `rankNodesForTask` 提供纯函数跨节点评分排序。

---

## 4. 关键架构取舍（为什么这样做）

### 4.1 零信任哑门铃 `bell-relay` + 5 分钟保底巡检
- **问题**：公网轮询 GitHub API 慢且易耗限额；把 Webhook 直接打到内网机器需要穿透与公网暴露；把代码/Token 放云服务器又违背隐私与安全。
- **取舍**：云服务器只运行极简 `bell-relay`（内存上限 128 MB），仅验证 GitHub Webhook HMAC 签名并向 SSE 客户端广播 `{ repo, sha, seq }`。客户端拉取评估完成后才后置 `POST /ack`；同时配合 5 分钟低频 `safetySyncMs` 保底巡检，主控另外每 30 秒用 `git ls-remote` 看一眼服务器从没通知过的项目（`_startLookout`），有新提交就更新看板并转告其他电脑；即使偶发网络抖动漏掉信号也能自愈。检查任务表出错时先在本机重试，仍失败就不发 `/ack`，由中继稍后重发；每次信号、开工、收工和失败都写进 `audit.log`。

### 4.2 Git 远端原子 CAS 租约 + Fencing `epoch` + 服务端强门禁
- **问题**：引入 Redis / Postgres 等外部锁服务会大幅提高部署与运维门槛；仅靠 `plan.md` 文本标记无法防并发抢单和“断网后旧进程复活乱覆盖”。
- **取舍**：直接利用每个仓库自带的 Git 远端引用 `refs/claims/<task>` 做原子 CAS 抢占，并附带单调递增的 Fencing Token `epoch`。
  - 续约遇网络抖动**绝不**强杀正在执行的 CLI；
  - `env_error` / `aborted` 不推 `task/*` 分支，**零 Actions 分钟数消耗**；
  - GitHub Actions `merge-gate.mjs` 默认强制校验活跃租约、`epoch`、`runId`、`role` 与分支名 `task/<id>-e<epoch>` 一致（可选启用 HMAC 信封验签与 `ci_full` 门禁实测），并在服务端按分支并发 + 8 次带退避 CAS 重试串行合入目标分支（`setup-repo` 选定，默认 `dev`）；推送前再核对一次租约，合并和释放租约是同一次原子推送。迟到的旧结果移到 `late/<任务号>-<运行号>`。

  - 合并可以不经过 GitHub Actions：`policy.json` 的 `mergeBy: "computer"` 时，由 `mergeComputer` 那台电脑（`worker/lib/merge-desk.mjs`、`local-merge.mjs`）用同一套 `merge-gate`、`merge-finish` 规则测试并合并，一次原子推送；`mergeBy: "github"` 但 Actions 起不来时，主电脑接手。做完未合并的任务，租约到期也不会被重做。
  - 项目可以不放 GitHub：代码、任务表和 `refs/claims/*` 存在用户自己的一台电脑（`<dataDir>/repos/<owner>/<name>.git`，`worker/lib/code-store.mjs`），领任务、续约、合并仍是同一套 Git 协议。
    - 地址写成 `fleet://<存放处>/<owner>/<name>.git`；所有 Git 命令由 `storeGitEnv()` 注入 `url.*.insteadOf`，实际只访问本机控制台的 `/git/<存放处>/`。是自己存的就交给 `git http-backend`（另带 Git LFS 接口），不是就转发：先试局域网直连，不通就经云服务器分块传，全程用存放处自己的密钥加密，云服务器读不到也不保存。
    - 密钥只在配对过的电脑之间传，不进网页、工作目录和提示词，所以 AI 不能绕过检查直接推送。直连前对方要先用密钥证明身份。
    - 没有 webhook 可用，改由每台电脑对存放处保持一个长轮询（`_wait`），有推送立刻回应。
    - 搬家由主电脑发起（`/api/projects/store`）：所有电脑都在线且没有任务在做才搬；先整份复制，再让所有电脑暂停、补齐差异、一起换地址，最后回头核对旧地方有没有新改动；任何一步失败就换回原来的地址。旧的那份不删。
    - 从 GitHub 搬来的项目，有改动时每小时推回 GitHub 当备份，从不强推；被拒绝就提醒，不覆盖。
    - 代价：存放的电脑关着，其他电脑就领不了任务；云端会话和 Grok Bot 读不到这样的项目。
  - 同一个网络里的即时通知不需要云服务器：主电脑读到项目分支有新提交（`runner.inspectRepo` 比较 `_heads`），就让直连的电脑马上 `/api/control/resync`（`nudgePeers(..., { direct: true })`）；走云服务器的电脑由门铃通知，不重复叫。向导选的搭配存在 `worker.json` 的 `setup: { link, merge }`，`merge` 只决定新项目默认由谁合并。
  - 默认 `verifyMode: "ci_full"`：合并前由单独的只读任务 `verify` 重跑 `policy.json` 的 `testCommand`。没通过就不合并，代码留在 `blocked/<任务号>-<运行号>`；没配测试命令时会在通知里写明没有重跑；`requireTests: true` 时则不合并。已装过的仓库要重新运行 `setup-repo` 才会换上新流程：文件被改过就先停下，加 `--force` 才替换并备份；`policy.json` 只会改 `targetBranch`。
- **会话命名**：每次开工的提示词第一行都是 `<项目简称><任务号> <做什么>`（简称取项目的 `displayName`），多数 CLI 用它当会话名；豆包另外用 `doubao rename` 改名。

### 不该停下来等人的，自己接着做
- 和刚合并的改动冲突、只违反“能改哪些文件”的规则、合并前重跑测试没通过：任务写回“未做”，备注记 `自动续做 <时间>：<原因>`（`merge-finish.mjs` 的 `updatePlanRow` 一处决定）。自最近一次打回或回答起最多 2 次，之后照旧“阻塞”。这个记号不算打回次数，AI 的汇报里写它会被拆开。
- 下一轮先把上一轮成果放回来，冲突的文件带标记留给 AI 合；标记没删干净不算交活。开工提示词写明这个岗位能改什么。
- 本机合并时，测试结果写在合并提交正文里；验收的 AI 只认目标分支 first-parent 上的那条合并提交。
- AI 工具说“断线重连”后 10 分钟没有任何动静，按网络故障停下重来，最多再试 2 次；一直没动静（卡滞）自动接着做 1 次。两种共用次数，总共不超过 2 次。

### 4.3 分层诚实安全边界
- 用户指定了 `bwrap` 或 `container` 却用不了时不开工，不会退回没有隔离；只有 `auto` 可以退回，并在看板上提醒。岗位的 `testCommand` 和 AI 用同一套隔离。
- 不宣称“全平台绝对安全”，而是在体检栏、文档和弹窗中如实标注当前节点的实际隔离等级：
  - **Linux + `bubblewrap`**：OS 级文件系统沙箱（根只读，仅开放工作目录和必要 CLI 状态目录；`~/.config` 与 `~/.local/share` 使用 `--tmpfs` 后**显式白名单**挂载；遮蔽 `.ssh` / `.gnupg` / `.mozilla` / `.pki` / `.config/gh` / `.local/share/keyrings` / `.agent-fleet` / `.github-token`）。
  - **Windows / macOS**：当前为 `env-only`（工作目录 + `sanitizeEnv` 环境变量脱敏），建议高敏仓库使用 WSL2 或专用低权限系统账号。
- 控制台默认只监听 `127.0.0.1`。配对、远程访问开关、GitHub 登录同步、主控建议和反馈处理限本机操作。工作电脑可向已认证的主控提供本机反馈列表和诊断上下文，并接受单次诊断请求。远程调用不能聚合他机反馈、应用建议或执行反馈修复。直连和隧道转发都标记为远端请求，避免把同机转发当成本机操作。

### 4.4 零外部 npm 依赖 + 零构建前端 + 双形态接入
- **零依赖纯 Node.js ESM（本地兼容 `>= 18.15`）**：任何新电脑免装构建链、免 `npm install`，通过一行脚本即可装好便携版 Node 与后台自启服务，长期维护也不会被第三方依赖漏洞拖垮。
- **通用 ACP 协议 & 声明式 JSON 适配器**：新增第三方 CLI 只需放入一个 JSON（支持 `cli`、`acp` 和 `webhook` 三种协议），不污染开源仓库、不绕过任何商业校验。
- **面向人与面向 Agent 并重**：人类有低门槛拆分式 Web 控制台（`index.html` / `style.css` / `app.js` / `guide.html` / `guide.js`）；外部 AI Agent 有 `soloyard mcp`、`tasks --json --dry-run`、`AGENTS.md`、`llms.txt` 与便携式 `SKILL.md`（升级时自动同步已安装副本）。

### 4.5 任务、反馈与接入

- **插件**。新工具优先在 `plugins/*.json` 声明功能。程序按声明推导权限，权限指纹变化后重新确认。
- **验收和提问**。`ai-review.mjs` 选择待验收工作，写回前核对最新任务，保留已有人工结论。`questions.mjs` 管理提问与升级，`sessions.mjs` 保存可恢复的会话和工作进度。能复用会话的工具收到答复后接着做。
- **建议和反馈**。`advice` 提供建议，只有符合自动模式规则的操作才可自动执行。`feedback` 收集故障信息，修复建议需确认，补丁需审阅。每个服务实例独立记录正在处理的请求，定时检查与手动操作共享本实例的进度。内部本机请求由本机入口或本机后台发起，远程管理请求在进入流程前就被拒绝。
- **记忆和统计**。`memory.mjs` 将已确认的项目决定带给后续任务。`stats.mjs` 按运行记录、验收结果和实际报告的用量汇总数据，缺失的费用不估算。
- **网址接活**。`webhook-job.mjs` 通过 `handoff/*` 分支交接文件，等待带 `[handoff:done]` 的提交。每个适配器独立保存配置。体检只上报规范化网址的 SHA-256 前 24 位十六进制指纹，忽略网址片段，保留查询参数。主控对在线且启用的适配器比对指纹，在总览及相关电脑的体检中提醒。提醒不锁任务，离线电脑、未升级的电脑和同一 Bot 的不同网址可能无法比对。

### 4.6 分批拆分与验证

各批次都保留原来的对外入口。拆分后按下表检查，再运行 `npm run check` 和 `npm test`。

| 范围 | 已拆出的职责 | 验证重点 |
|---|---|---|
| 网页 | `console-state.js` 提供公共状态，`board-view.js` 渲染看板，`task-view.js` 管理任务详情。电脑、项目和 AI 工具各有视图。`fleet-sync.js` 最后加载并启动刷新和事件订阅。 | 逐个请求页面引用的脚本，按实际顺序加载，检查弹窗、看板和任务入口 |
| 调度 | `runner.mjs` 负责调度、运行登记和结束清理。`task-executor.mjs` 处理任务执行与交付，`review-executor.mjs` 处理验收和答复，`cli-ops.mjs` 处理工具安装、插件、登录和自查。 | 禁用工具不启动、登录不串账号、同一岗位只跑一个任务 |
| HTTP 服务 | `server.mjs` 校验来源。账号、GitHub、任务、工具与插件由 `worker/ui` 下对应的 `*-routes.mjs` 处理。 | 模拟本机、远程直连与隧道请求，核对拒绝结果和允许的诊断流程 |

### 4.7 模块化与长期可维护性
- **逻辑与 I/O 解耦**：`scheduler.mjs`（调度算法）、`config-store.mjs`（配置解析与校验）、`roles.mjs`（角色与提示词）均为纯函数模块，可独立单测。
- **服务与路由解耦**：`peers-routes.mjs` 独立于 `server.mjs`；网页只读写同一套 HTTP 接口。
- **无人值守自维护**：`maintenance.mjs` 每 12 小时自动清理过期运行日志、轮转 `audit.log` 并维护 bare Git 镜像（也支持 `soloyard gc`）；`upgrade.mjs` 先在临时 worktree 中校验全量语法与 `doctor` 后再热切换；`scripts/check.mjs` 与 5 矩阵 CI（Ubuntu Node 20/22/24 + Windows Node 22 + macOS Node 22）保障持续稳定。

### 4.8 Codex 额度恢复续接与可选 Auto 智能路由（实验性，默认关闭）
- **默认关闭与硬锁定**：`quotaPolicy.resumeCodex` 与 `autoRouting.enabled` 默认均为 `false`；显式 `task → role → project → cli` / `native` 模型锁定以及已进入额度续接的任务**绝不会被 Auto 路由覆盖**。
- **无损挂起与 fail-closed 续接**（`quota-wait.mjs` / `quota-dispatch.mjs` / `codex-probe.mjs`）：仅在确认 Codex 额度耗尽且非超时/非抢占时保留原工作区改动、将远端占用转为 `quota_wait`；续接前二次核验同账号指纹、同工作区 inode/HEAD、同模型与新鲜额度窗口后才按原线程 UUID 续接；超时、退出不明、登录失效、网络/环境异常或配置漂移一律转人工保护并保留远端等待标记。
- **作用域隔离与跨机保守去重**（`accounts.mjs` / `auto-router.mjs`）：通过 `resolveAccountScopeId` 将配置 `accountId` 与状态 `stateAccountId` 分离（专属 `role.cliHome` 使用 `home:<hash>` 隔离指纹、额度与冷却，不触发 `autoFailover`、不污染默认账号）；对外脱敏剥离 `accountId`/`accountKey`/`accountFingerprint`/`cliHome`；跨机同已验证 `accountKey` 按保守最小余量去重（绝不相加）。
- **探测统一受控**：`codex`、`agy`、`copilot` 及插件身份/额度探测统一经过 `sanitizeEnv()` 与 `wrapSandbox()`；沙箱内无凭据时 fail-closed 返回额度未知。
- **只读接口与已知边界**：提供只读 `GET /api/routing/preview` 与 `GET /api/routing/snapshots`；后台 `refreshPeerRoutingSnapshots` 当前仅同步 **HTTP(S) 直连对等机**（`relay://` 后台同步暂未接入），真实 Codex 付费额度/返回边界、四机物理联调、外部账单与旧仓模板迁移尚未实网验证。

---

### 4.9 给谁用，以及低门槛
- **主要用户是一个人开公司、做副业的人**，不一定会编程。硬要求：从安装到派出第一个任务只点按钮；每个错误旁边都有能走下去的按钮；简略模式只留这些，专业设置放在详细模式。
- **分工只是配置**：团队模板（`team-templates.mjs`）和岗位预设只是起点，程序里没有写死的岗位分配。网页按这台电脑装了哪些工具来配（`team-view.js` 的 `assign`，纯函数）。
- **项目没准备好就明说**：目标分支上没有接收 `task/*` 的流程时，AI 做完也交不上来，所以看板标红并给按钮（`project-ready.mjs`）。只有用户点了才往项目里提交；已有文件不改，自带合并流程的项目不动。
- **拆目标只出草稿**：`goal-plan.mjs` 让主控电脑上的 AI 读项目的拷贝后写清单，只认已有岗位和前面的任务号；派出去要人点。
- **工具信息靠问，不写死**：模型、版本、套餐每天用工具自己的命令读一次（`cli-info.mjs`，怎么问写在插件文件里），只留登记过的字段。思考强度按任务、岗位、工具的顺序取第一个设了的；工具或模型不支持就用它的默认并写进日志，不让任务失败。

### 界面和提醒里怎么说“项目在哪、谁合并”
代码和任务表可以在 GitHub 或某台电脑上，测试合并的可以是任何一台电脑，新任务可以靠云服务器、直连或定时查看得知。说某个项目时写它真正存的地方和真正合并的电脑（网页用 `placeName(repo)`，后台用 `code-link.mjs` 的 `placeName(url)`），说一般流程时用通用说法；只有登录、额度、搬家备份、云上 Bot 这类真的只跟 GitHub 有关的才提 GitHub，没有项目用到它时不催也不显示。新写的带 GitHub 的句子要先登记进 `tests/github-words.json`。

### 关别人的程序：宁可不关
运行结束只关这次运行期间在它工作文件夹里开起来的程序，从终端或桌面打开的不动；运行之前就开着、结束之后才开的，只告诉用户是谁占着，点按钮确认了才关。名单永远由程序所在的电脑自己列，不接受网页传来的进程号。

## 5. 演进与扩展指南

在不破坏核心不变量的前提下，常见扩展只需改动单个位置：

- **接入新 AI CLI**：在 `my-adapters/*.json` 添加声明式配置（或在控制台「管理 AI 工具」填写），必要时声明 `"protocol": "acp"`、`"maxConcurrent": 1` 与 `"configDirs": [...]`。
- **新增角色预设**：在 `worker.json` 的 `rolePresets` 中追加 `{ key, label, id, aliases, needs, does, doesNot, allowedScope, heavy, promptExtra }`，自动与内置 6 套角色合并。
- **新增自定义互斥资源**：在 `worker.json` 设置 `"exclusiveResources": ["blender", "xcode"]`，调度器即会自动按默认上限 `1` 保护该资源。

---

## 6. 核心需求汇总与当前实现总览

下表汇总当前版本已落地的完整产品需求与工程实现，便于后续迭代与验收对照：

| 需求域 | 用户目标 | 当前实现与安全边界 |
|---|---|---|
| **管理层会话与零套娃** | 管理层去特定客户端绑定，Web 端专注看板与高敏运维 | 移除 Web 内置对话弹窗；**任意支持 MCP 的外部客户端**（Codex / Gemini / Copilot / Antigravity / Cursor 等）经 **`fleet_*` MCP 工具**管理身份分工、派单、介入与日常运维。`dispatchedBy` 属协同标识（非密码学硬权限隔离）；约定同一时刻只开一个 GM 决策会话、每仓一个 Lead 会话。 |
| **全路径 `disabledClis` 风控隔离** | 彻底移除全部 Claude Code 集成，禁用有风控风险的 CLI | 已移除 `worker/adapters/claude.mjs`、`plugins/claude.json`、`/api/oauth/usage` 探测及 `setup-agent` `~/.claude*` 写入，`bwrap` 永久遮蔽 `~/.claude` 与 `~/.claude.json`；`disabledClis` 在 `doctor`（跳过 `detect()`）、`smokeTestCli`、`interveneTask`、`checkAccount`、`startCliLogin` 全路径拒绝启动，Web 与 `/guide` 默认隐藏（折叠开关供排查）。 |
| **并发、幂等与唯一性治理** | 防止多管理层同时写 `plan.md` 冲突、误抢租约与双头管理 | `dispatchPlanTask` 按仓库加锁 + 最多 4 次 rebase 重试 + `idempotencyKey` 24h 去重；`worker` 节点服务端拒绝管理层写接口；MCP `forceRelease` 必须填写 `reason` 并审计 `operator` / `previousHolder` / `previousEpoch`；`/api/accounts` 增删切号与自动切换限制 loopback；`art-review` 返回 `previousDecision` 与 `conflict`。 |
| **模式与登录状态实时同步** | `/`, `/guide`, 多标签页与主分节点间的模式和登录态时刻一致 | 后端 `effectiveNodeRole`（`standalone`/`hub`/`worker`）为唯一真源；`/guide` 订阅 SSE (`/api/events`)、`visibilitychange` 与 `storage`；`POST /api/peers/sync-github` 支持 `ALL` 批量同步且新配对时自动补同步 GitHub 登录态；`doctor` 在本机登录文件更新后自动清理过期 `need_login` 缓存 |
| **CLI 登录态和额度** | 看得到每个 CLI 的登录状态、计费方式、剩余额度或积分、调用次数 | `doctor` 汇总 `accountSummary`，显示在账号窗口和 `/guide`；远程电脑的只读，可以刷新额度 |
| **安装即向导与新手友好** | 拉取安装后立即展示交互向导，不确定步骤可稍后再补，新手不友好选项带悬停 `?` 解释 | 首次访问 `/` 自动跳 `/guide?welcome=1`；每步提供「不确定，先跳过稍后再补」；全局复用视口防溢出的 `.help-tip` / `.help-float` 悬停说明组件 |
| **零端口多机与分层安全** | 跨网/隔离虚拟机免开端口连接，开源干净无个人隐私泄漏 | 公网云主机 `bell-relay` 纯出站 SSE + AES-256-GCM 端到端加密隧道；`npm run check` 执行语法、路由匹配与个人域名/IP/密钥防泄漏扫描 |
- **新增任务源**：在 `worker/sources/` 实现 `parse` / `pickNext` / `specPath` 契约并在 `worker/sources/index.mjs` 注册即可。
