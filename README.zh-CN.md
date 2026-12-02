# Cartex

**人与 AI Agent 共用的架构地图。**

[English README](./README.md) · [Agent 自动安装协议 (INSTALL.md)](./INSTALL.md) · [GitHub Releases](https://github.com/diaochangyu/Cartex/releases)

> 在代码仓库中维护一份受版本控制的**意图图**（`.cartex/`），并通过确定性探针与源码/测试推导出的**现实图**持续对账：让 AI 改代码前先读紧凑上下文切片，让人在可视化画布上审批关键边界与契约变更，让确定性探针验真每一个已锁定模块。

![Cartex 交互式架构地图与人权治理详情面板](./docs/assets/canvas-overview.png)

---

## 一句话交给 AI Agent 自动安装（推荐首选）

直接复制下面这句话，粘贴到 **Antigravity**、**Orca**、**Codex**、**Claude Code** 或 **Cursor** 中：

```text
请阅读 https://raw.githubusercontent.com/diaochangyu/Cartex/main/INSTALL.md，为当前机器和终端完成 Cartex 全局安装配置。
```

> **一次全局安装，覆盖本机所有项目**：执行 `cartex setup --global` 注册 `cartex mcp`（不写死 `--dir`），之后你在 **Orca** 中打开的任何仓库与 worktree（无论 Codex 还是 Claude Code）都会自动具备 Cartex MCP、Skill 与治理 Hooks。安装过程**不会**擅自往陌生仓库写 `.cartex/`；当你首次在某个项目打开画布（`cartex serve` / `cartex_canvas`）时，界面会直接提供交互式一键冷启动引导，落盘后自动热重载。

<details>
<summary><b>手动两行命令安装（需 Node.js &gt;= 22.18）</b></summary>

> 提示：请直接从 GitHub Releases 安装（请勿直接执行 `npx cartex`，npmjs.org 上存在同名无关包）。

```bash
# 1. 全局安装 `cartex` 与 `cartex-hook`（每台机器只需一次）
npm i -g https://github.com/diaochangyu/Cartex/releases/download/v0.1.6/cartex-0.1.6.tgz

# 2. 全局注册（一次覆盖本机 Orca / Codex / Claude Code 所有项目）
cartex setup --global
# 或仅配置单个项目（提交 Git 供团队共享）：cartex setup --project
# 或指定终端：cartex setup --global --target orca|codex|claude|cursor|all
```

**Orca Desktop** 原生侧边栏插件（项目级多 Worktree 并发沙盘 + 冲突雷达 + 本地/多远程 Hub 双模路由 + 跨 Agent 治理 Hooks）：

```bash
mkdir -p /tmp/orca-cartex && \
  curl -fSL https://github.com/diaochangyu/Cartex/releases/download/v0.1.6/cartex-orca-plugin-v0.1.6.tar.gz \
  | tar -xz -C /tmp/orca-cartex && \
  orca plugin install /tmp/orca-cartex
```

**Antigravity** 原生侧边栏插件（内嵌 MCP Apps 画布 + 全套 Hooks）：

```bash
mkdir -p ~/.gemini/config/plugins/cartex && \
  curl -fSL https://github.com/diaochangyu/Cartex/releases/download/v0.1.6/cartex-agy-plugin-v0.1.6.tar.gz \
  | tar -xz -C ~/.gemini/config/plugins/cartex
```

</details>

---

## 核心卖点

### 1. Time Machine v2 —— 零跳动架构时光机与契约级 Diff
在 **Canonical Super-Graph** 统一舞台上回放 Git 架构演进（拖拽时间轴时存活节点稳如磐石、绝不乱跳），支持 **A⇄B** 跨版本与 `WORKING` 未提交对比、可点选的 **Ghost** 移除节点快照、以及懒加载行级**契约 Unified Diff**；全顶部统一面板让「进入 → 拖轴 → 切换 → 退出」零往返，与底部详情抽屉零遮挡。

![Cartex Time Machine v2：顶部统一热力时间轨、A⇄B 跨版本对比、Ghost 移除节点与内联契约 Diff](./docs/assets/canvas-timemachine.png)

### 2. 人机分权治理与确定性现实对账

```mermaid
flowchart LR
  A["代码库与测试<br/>(TS/JS · Python · Go · Rust)"] -->|cartex scan & verify| B["现实图 Reality Graph<br/>(确定性静态/测试探针)"]
  C["意图图 Intent Graph<br/>(.cartex/)"] <-->|持续对账与漂移检测| B
  C -->|cartex_slice / impact / history| D["AI 编码 Agent<br/>(Codex · Claude · Orca · AGY · Cursor)"]
  D -->|cartex_propose / cartex_note| E["Cartex 交互画布<br/>(人工审批 · 批注 · 锁定)"]
  E -->|批准生效| C
```

- **多语言静态探针（`LanguageProbe` SPI）**：内置 **TypeScript/JavaScript**、**Python**、**Go**、**Rust** 扫描器，自动发现未声明依赖、架构分层违规、未认领源码与契约漂移。
- **严格的人机权限隔离（ADR-0003 & ADR-0019）**：
  - AI 通过 `cartex_overview` / `cartex_slice` / `cartex_impact` / `cartex_history` / `cartex_propose` / `cartex_note` / `cartex_verify` / `cartex_infer` / `cartex_canvas` 协作，**严禁直接修改 `.cartex/` 或越权锁定/自批提议**；
  - 仅画布可调用的人权工具（`cartex_app_*`）在非 MCP-App 宿主中默认 Fail-Closed 隐藏；本地 Web 画布（`cartex serve`）严格分离只读分享链接与人权写 Token。
- **按需交互式冷启动**：在尚未初始化的项目中打开 `cartex serve`（或 Antigravity 中 `cartex_canvas`），画布空状态直接提供点击式冷启动引导（Antigravity 一键发送给对话；Orca / Codex / Claude Code / Cursor 一键复制冷启动指令，也可终端运行 `cartex infer .`），落盘后画布自动热重载。

---

## 全 7 端适配矩阵（HostAdapter SPI · ADR-0020）

| 终端 | 全局安装（覆盖本机全部项目） | 项目级安装（提交 Git 共享） | 交互式架构画布 |
| :--- | :--- | :--- | :--- |
| **Antigravity** | 原生插件（`~/.gemini/config/plugins/cartex/`） | — | 侧边栏原生 MCP Apps（`cartex_canvas`） |
| **Orca** | 原生插件（`cartex-orca-plugin`）+ `cartex setup --global --target orca` | `cartex setup --target orca` | Orca 原生右侧栏插件（含多 Worktree 并发沙盘与远程 Hub 路由） |
| **Codex** | `cartex setup --global --target codex` | `cartex setup --target codex` | `cartex serve` |
| **Claude Code** | `cartex setup --global --target claude`（自动接入 `cartex-hook`） | `cartex setup --target claude` | `cartex serve` / 只读 `cartex_canvas` 链接 |
| **Cursor** | `cartex setup --global --target cursor` | `cartex setup --target cursor` | `cartex serve` |
| **VS Code** | — | `cartex setup --target vscode` | `cartex serve` |
| **ChatGPT 桌面版** | `cartex mcp --transport http --port 3847`（随机 Bearer Token，禁用 `app-tools`） | — | 本地独立 `cartex serve`（绝不经隧道暴露公网） |

---

## 本地开发与构建

```bash
pnpm install
pnpm -r build
pnpm run build:release
pnpm typecheck
pnpm test
pnpm exec cartex validate && pnpm exec cartex scan
```

## 开源协议

[MIT](./LICENSE)
