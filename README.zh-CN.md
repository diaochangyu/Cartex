# Cartex

**人与 AI Agent 共用的架构地图。**

[English README](./README.md) · [Agent 自动安装协议 (INSTALL.md)](./INSTALL.md) · [GitHub Releases](https://github.com/diaochangyu/Cartex/releases)

Cartex 在代码仓库中维护一份受版本控制的**意图图**（`.cartex/`），并通过确定性探针从源码与测试中推导出**现实图**进行持续对账：让 AI 在改代码前先读紧凑的上下文切片，将关键架构边界与契约变更置于人工审批门禁之后，并由探针验真驱动模块成熟度流转。

---

## 核心能力

- **意图图与现实图对账**：内置 **TypeScript/JavaScript**、**Python**、**Go**、**Rust** 多语言静态探针，自动发现未声明依赖、架构分层违规、契约漂移与未认领源码文件。
- **人机权限隔离（ADR-0003 & ADR-0019）**：
  - AI 仅可读取切片（`cartex_slice`）、评估影响（`cartex_impact`）、追溯演进历史（`cartex_history`）、提交提议（`cartex_propose`）、记录批注（`cartex_note`）与运行探针（`cartex_verify`），**严禁直接修改 `.cartex/` 或越权锁定/自批提议**；
  - 仅画布可调用的人权工具（`cartex_app_*`）在非 MCP-App 宿主中默认 Fail-Closed 彻底隐藏；本地 Web 画布采用**读写双 Token 隔离**，绝不向模型泄露写权限 Token。
- **交互式架构画布与 Time Machine v2**：
  - React Flow + ELK 多层嵌套布局、常驻底部状态栏与工作区切换/防抢占锁、提议审阅与批注单条/批量提交给 AI；
  - **Time Machine v2**：全顶部统一时光机面板（控制、热力轨、退出原地收拢，与底部 Inspector 零遮挡）、**Canonical Super-Graph** 跨帧零跳动统一舞台、**A⇄B** 跨版本与 `WORKING` 未提交对比、可点选的 **Ghost** 移除节点快照、懒加载行级**契约 Unified Diff**、单模块考古与 AI 只读工具 `cartex_history`。
- **基于 HostAdapter SPI 的全 7 端适配（ADR-0020）**：Antigravity、Claude Code、Orca、Cursor、Codex、VS Code、ChatGPT 桌面版。

---

## 1 分钟快速上手

环境要求：**Node.js >= 22.18**。

### 第一步：从 GitHub Releases 全局安装 `cartex` 与 `cartex-hook`

> 提示：`v0.1.0` 直接通过 GitHub Releases 分发（请勿直接执行 `npx cartex`，npmjs.org 上存在同名无关包）。

```bash
npm i -g https://github.com/diaochangyu/Cartex/releases/download/v0.1.0/cartex-0.1.0.tgz
```

安装完成后全局可用 `cartex` 与 `cartex-hook`，离线秒启、零 `npx` 冷启动延迟。

### 第二步：一行命令完成项目级配置

```bash
# 通用项目配置（.mcp.json + .codex/config.toml + .agents/skills/cartex/SKILL.md）
cartex setup --project

# 按需指定终端：
cartex setup --target orca     # Orca（worktree 自动继承 + 嵌入式浏览器）
cartex setup --target codex    # Codex（.codex/config.toml + Skill）
cartex setup --target claude   # Claude Code（.mcp.json + 本地 Hooks + Skill）
cartex setup --target cursor   # Cursor（.cursor/mcp.json + Rules + Skill）
cartex setup --target vscode   # VS Code（.vscode/mcp.json + Skill）
cartex setup --target all      # 生成全部项目级配置
```

或者直接对你的 AI Agent 说一句话自动安装：

> 请阅读 `https://raw.githubusercontent.com/diaochangyu/Cartex/main/INSTALL.md`，为当前机器和项目安装并配置 Cartex。

### 第三步：冷启动建图与打开交互画布

1. 在 Agent 对话中执行 `cartex_infer(action: "prepare")` 与 `cartex_infer(action: "apply", ...)` 生成 `.cartex/`；
2. 打开交互画布：

```bash
cartex serve
```

- **Antigravity**：从 Releases 解压 `cartex-agy-plugin-v0.1.0.tar.gz` 到 `~/.gemini/config/plugins/cartex/`，侧边栏原生内嵌 MCP Apps 画布；
- **Orca**：每个 worktree 动态监听独立本地端口，可直接用 `orca tab create --url "<url>" --split right --json` 在 Orca 嵌入式浏览器中打开；
- **ChatGPT 桌面版**：通过 `cartex mcp --transport http --port 3847` 启动带随机 Bearer Token 的 Streamable HTTP 端点（强制禁用 `app-tools`），人权审批画布始终通过本地独立的 `cartex serve` 打开，绝不随隧道暴露公网。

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
