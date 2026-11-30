# Cartex

**人与 AI Agent 共用的架构地图。**

[English README](./README.md) · [Agent 自动安装协议 (INSTALL.md)](./INSTALL.md)

Cartex 在代码仓库中维护一份受版本控制的**意图图**（`.cartex/`），并通过确定性探针从源码与测试中推导出**现实图**进行持续对账：让 AI 在改代码前先读紧凑的上下文切片，将关键架构边界与契约变更置于人工审批门禁之后，并由探针验真驱动模块成熟度流转。

---

## 核心能力

- **意图图与现实图对账**：内置 **TypeScript/JavaScript**、**Python**、**Go**、**Rust** 多语言静态探针，自动发现未声明依赖、架构分层违规、契约漂移与未认领源码文件。
- **人机权限隔离（ADR-0003 & ADR-0019）**：
  - AI 仅可读取切片（`cartex_slice`）、评估影响（`cartex_impact`）、提交提议（`cartex_propose`）、记录批注（`cartex_note`）与运行探针（`cartex_verify`），**严禁直接修改 `.cartex/` 或越权锁定/自批提议**；
  - 仅画布可调用的人权工具（`cartex_app_*`）在非 MCP-App 宿主中默认 Fail-Closed 彻底隐藏；本地 Web 画布采用**读写双 Token 隔离**，绝不向模型泄露写权限 Token。
- **交互式架构画布与时间轴（Time Machine）**：React Flow + ELK 多层嵌套布局、提议审阅与一键撤回、批注单条/批量提交给 AI、以及基于 Git 历史的只读时间轴回放与图级结构对比。
- **全 7 端主流 AI 终端适配**：Antigravity、Claude Code、Orca、Cursor、Codex、VS Code、ChatGPT 桌面版。

---

## 1 分钟快速上手

环境要求：**Node.js >= 22.18**。

### 方式一：一行命令完成项目级配置

```bash
npx -y cartex setup --project
```

按需指定终端：

```bash
npx -y cartex setup --target claude   # 可选：cursor | codex | vscode | orca | chatgpt | all
```

### 方式二：一句话交给 AI Agent 自动安装

直接对你的 AI 编码助手说：

> 请阅读 Cartex 仓库的 `INSTALL.md`，并通过 `npx -y cartex setup` 为当前项目配置 Cartex。

### 打开交互画布

```bash
npx -y cartex serve
```

- **Antigravity**：安装原生插件后，侧边栏原生内嵌 MCP Apps 画布；
- **Orca**：每个 worktree 动态监听独立本地端口，可直接用 `orca tab create --url "<url>" --split right --json` 在 Orca 嵌入式浏览器中打开；
- **ChatGPT 桌面版**：通过 `npx -y cartex mcp --transport http --port 3847` 启动带随机 Bearer Token 的 Streamable HTTP 端点（强制禁用 `app-tools`），人权审批画布始终通过本地独立的 `npx -y cartex serve` 打开，绝不随隧道暴露公网。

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
