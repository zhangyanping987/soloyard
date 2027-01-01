# 多机协作教程（主节点 + 多分节点）

本教程说明如何用 **1 台主节点**（总经理与项目负责人所在设备）统一管理 **多台分节点**（按硬件分工的执行机），并实现**主节点添加项目后自动同步到各分节点**。

> **单设备模式**：如果只有 1 台电脑，跳过多机配对步骤即可——本机同时担任主节点（管理/看板）和分节点（执行）。
> **完整使用与测试验收手册**：见 [USER_AND_TEST_MANUAL.md](USER_AND_TEST_MANUAL.md)（或启动服务后打开 `http://127.0.0.1:4310/guide`）。

---

## 架构总览

```mermaid
flowchart TD
    User["老板（用户）"]
    Hub["主节点（指挥部）<br/>总经理 / 项目负责人会话（Claude / Antigravity）<br/>Web 任务与人物看板 · 统一添加项目"]
    Relay["可选：云端零信任门铃 bell-relay<br/>https://relay.example.com/bell<br/>（只广播 repo/sha，不存代码与密钥）"]
    W1["分节点 A（Linux / GPU）<br/>出图 · 重型构建 · 代码执行"]
    W2["分节点 B（Linux / 笔记本）<br/>日常开发 · 单元测试"]
    W3["分节点 C（Windows）<br/>跨平台构建 · 桌面端工具"]

    User <-->|"日常对话与拍板"| Hub
    Hub -->|"☁️ 云中继 AES-256-GCM 隧道（或局域网直连）<br/>同步项目 & GitHub 登录态"| W1
    Hub -->|"☁️ 云中继 AES-256-GCM 隧道（或局域网直连）<br/>同步项目 & GitHub 登录态"| W2
    Hub -->|"☁️ 云中继 AES-256-GCM 隧道（或局域网直连）<br/>同步项目 & GitHub 登录态"| W3
    Relay -.->|"SSE 秒级唤醒"| Hub
    Relay -.->|"SSE 秒级唤醒"| W1
    Relay -.->|"SSE 秒级唤醒"| W2
    Relay -.->|"SSE 秒级唤醒"| W3
```

| 角色 | 跑在哪 | 负责什么 | 推荐项目配置 |
|---|---|---|---|
| **主节点（Hub）** | 你平时和 AI 对话的主力设备 | 总经理 & 各项目负责人长期会话（Claude / Antigravity）、Web「任务 & 人物看板」、统一添加/同步项目 | 勾选 **「仅看板 / 指挥部模式」**（`roles: []`），只看进度、不抢执行活（单设备时照常配岗位） |
| **分节点（Worker）** | 任意 Linux / macOS / Windows 电脑 | 按本机硬件和已登录 CLI 自动领活、沙箱执行、提交 PR | 保留默认或按硬件分配岗位（如 `dev-1`、`art-1`、`qa-1`） |
| **云端门铃（可选）** | 廉价云服务器 | 接收 GitHub Webhook 并秒级叫醒各节点；无门铃时节点自动按 60s 轮询 | 不存放源码、GitHub Token 或 SSH 密钥 |

**项目同步规则**：主节点新增或修改项目（中文简称、分支、任务来源）时，同步到分节点会**保留分节点已有的执行岗位**——新项目在分节点默认以 `roles: []` 落盘，不会覆盖各机器自己的硬件分工。

> [!WARNING]
> **共享登录环境的账号安全提示**：切勿将同一份 `~/.claude` / `~/.claude.json` 复制到多台节点并发使用。若某节点处于共享登录态或共享出口环境，建议在 `worker.json` 配置 `"disabledClis": ["claude"]`（`bwrap` 会同步遮蔽 `~/.claude` 与 `.claude.json`），并保持 `autoFailover: false`。详见 [README.md](../README.md#安全与架构要点)。

---

## Step 1：部署云端零信任门铃（可选，多机秒级同步推荐）

在云服务器执行：

```bash
curl -fsSL https://raw.githubusercontent.com/zhangyanping987/soloyard/main/scripts/install.sh | bash -s -- relay
```

安装完成后记下输出里的：
1. 中继地址（例如 `https://relay.example.com/bell`）；
2. 每个节点对应的专属 `NODE_TOKEN`（如 `hub`、`worker-a`、`worker-b`）。

> [!NOTE]
> 如果 Nginx 启用了 **GeoIP 地区拦截**，请放行 `/bell/gh-hook`、`/bell/events`、`/bell/ack`、`/bell/rpc` 和 `/bell/rpc-reply` 五个精确路径（均由 HMAC 或 `NODE_TOKENS` Bearer 密钥严格鉴权，其中 `/rpc` 载荷采用端到端 AES-256-GCM 密文），避免使用代理/海外出口的节点收到 `403`：
> ```nginx
> set $af_block $geoip_final_block;
> if ($uri ~ ^/bell/(gh-hook|events|ack|rpc|rpc-reply)$) {
>     set $af_block 0;
> }
> if ($af_block) {
>     return 403;
> }
> ```
>
> **新增节点免手改 JSON**：后续每加一台电脑，在云服务器上直接运行：
> ```bash
> soloyard relay-node add <节点名> --url https://relay.example.com/bell
> ```
> 会自动备份 `relay.env`、生成随机密钥、重启 `bell-relay.service` 并输出可复制的 `soloyard join` 命令。

---

## Step 2：部署「主节点」（总经理 & 负责人设备）

1. **一键安装并启动服务**：
   ```bash
   # Linux / macOS
   curl -fsSL https://raw.githubusercontent.com/zhangyanping987/soloyard/main/scripts/install.sh | bash
   ```
   安装脚本会自动完成：
   - 安装到 `~/.agent-fleet` 并注册 `~/.local/bin/soloyard`；
   - 配置后台开机自启（`systemd --user` / `launchd`）；
   - 自动将 `soloyard` MCP 与 Skill 集成到本机已安装的 Claude Code / Antigravity / Codex 等客户端。
2. **验证服务与面板**：浏览器打开 `http://127.0.0.1:4310`。
3. **登录 GitHub**（项目存在自己电脑上的可跳过）：点顶部「登录 GitHub」，按提示授权（或粘贴带 `repo, workflow` 权限的 Token）。
4. **连接门铃（如已完成 Step 1）**：在「⋯ → 安装向导」的“连接云服务器”填入 `https://relay.example.com/bell` 和主节点 Token 保存。

---

## Step 3：部署「分节点」（每台执行机）

在每台分节点电脑上执行：

1. **安装并启动**：
   - Linux / macOS：同 Step 2；
   - Windows PowerShell：
     ```powershell
     irm https://raw.githubusercontent.com/zhangyanping987/soloyard/main/scripts/install.ps1 | iex
     ```
2. **接入同一个门铃（如已部署 Step 1）**：打开该分节点的 `http://127.0.0.1:4310`，在安装向导的“连接云服务器”填写 `https://relay.example.com/bell` 和这台机器专属的 `<NODE_TOKEN>`。
3. **生成配对码（推荐云中继，免暴露端口、免重启）**：
   - 在分节点控制台点顶部 **「电脑」**；
   - 在 **「☁️ 云中继配对」** 卡片点 **「生成云中继配对码」**（立即生效，不开放 `0.0.0.0` 端口）；
   - 复制生成的配对码：`fleet-peer://relay://<节点名>#<密钥>#<节点名>`。
   - *几台电脑在同一个网络里时*不需要云服务器：在安装向导第一步选“几台电脑，在同一个网络里”，点「生成配对码」会自动开启并重启，免费，几秒内收到新任务。
4. **登录并实测 AI 工具**：点 **「⋯ → 设置中心 → AI 软件与模型 → AI 工具管理」**，登录本机要用的 CLI（如 `doubao`、`workbuddy`、`codex` 等），点击「测试能不能用」，确认出现 **`可写代码`** 徽章。

---

## Step 4：在主节点配对分节点并同步项目

回到**主节点**浏览器（`http://127.0.0.1:4310`）：

1. **添加分节点**：点顶部 **「电脑」** → 粘贴分节点配对码 → 点 **「测试连接并添加」**。
2. **一键同步 GitHub 登录态**：在已接入的在线分节点右侧点 **「同步 GitHub」**（通过 `relay://` AES-256-GCM 端到端加密隧道或局域网 / Tailscale Bearer 通道安全同步）。
3. **添加项目并自动同步**：
   - 点顶部 **「+ 加入项目」**，选择或粘贴仓库（如 `owner/repo`）；
   - 填写 **项目中文简称**（如 `项目A`）；
   - 主节点若不跑执行活，勾选 **「仅看板 / 指挥部模式」**；
   - 保持勾选 **「保存后自动同步此项目到已配对的分节点（保留分节点已有岗位）」**；
   - 点击 **「保存并开始监听」**。
   - *后续新增了分节点时*：只需在「电脑」点 **「把这里的项目加到全部电脑」** 或单节点右侧 **「同步项目」**。
4. **为分节点分配执行岗位**：在顶部节点切换栏点进各分节点，打开该项目的「管理」，按硬件配置岗位（如 GPU 机配 `art-1` / `dev-1`，普通笔记本配 `dev-1` / `qa-1`）。之后主节点再次同步该项目元信息时，不会覆盖分节点已配好的岗位。

---

## Step 5：日常协作工作流

- **对话指挥**：直接在主节点的 **Claude / Antigravity** 会话里维护固定对话（如 `总经理`、`项目A | 负责人`），它们直接调用本机 `soloyard` MCP 查进度、派单、介入和看日志。
  - 新开负责人会话时，在主节点控制台项目卡上点 **「复制 Claude 口令」** 粘贴即可接班。
- **看全局进度**：浏览器保持打开主节点 `http://127.0.0.1:4310`，切换到「全部节点」即可在首页 **「任务 & 人物看板」** 一眼看到所有机器在线状态、每个项目的待做/正在做/待拍板/阻塞数、实时在岗执行者。
- **备用高管台**：如果某个外部客户端额度用完，也可点控制台顶部「👔 总经理 / 负责人」临时切换别的已登录 CLI 顶上。
- **MCP 自动化同步**：在主节点 Claude / Antigravity 中也可直接调用 `fleet_sync_projects`（可选 `repo`、`peerId`）完成项目同步。

---

## Step 6：常见问题排查

| 现象 | 原因 | 处理方式 |
|---|---|---|
| 安装时提示 `Failed to connect to user scope bus` | 非登录 shell 缺少 `XDG_RUNTIME_DIR` | 执行 `export XDG_RUNTIME_DIR=/run/user/$(id -u)` 后重新运行 `soloyard install` |
| 门铃一直停在 `INIT` / `curl` 返回 `403` | 云端 Nginx GeoIP 拦截了海外或代理出口的门铃路径 | 按 Step 1 放行 `^/bell/(gh-hook|events|ack|rpc|rpc-reply)$` 并 `nginx -t && systemctl reload nginx` |
| 同步项目后分节点没开始领活 | 新项目默认以 `roles: []` 同步到分节点，防止误抢重活 | 在主节点切到该分节点 → 项目「管理」→ 添加对应岗位并保存 |
| `doubao` 等 CLI 报 `RuntimeLock` 锁冲突 | 该 CLI 为单实例，不支持同机并发 | 确认适配器 `maxConcurrent: 1`，且不要同时手动运行多个冒烟测试 |
| 跨公网配对连不上分节点 | 两台电脑不在同一局域网或虚拟机隔离了私网 IP | 优先使用 **「☁️ 云中继配对」**（`fleet-peer://relay://...`，纯出站 HTTPS 免开端口）；仅内网低延迟场景才用 Tailscale / WireGuard 直连 |
