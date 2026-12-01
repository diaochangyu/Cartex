# ADR-0020：以 `HostAdapter` SPI（`packages/hosts`）解耦多宿主治理与配置适配

- 状态：已采纳（2026-12-01）
- 关联：ADR-0002（ID 不可变）、ADR-0003（人机权限隔离）、ADR-0018（原生插件分发）、ADR-0019（跨宿主安全隔离）

## 背景

Cartex 早期（P6）仅对接 Antigravity 宿主，因而创建了 `packages/agy-plugin`。演进至 P11 后，Cartex 已支持 Antigravity、Claude Code、Orca、Cursor、Codex、VS Code、ChatGPT 桌面版 7 大终端，原有结构暴露出三类架构问题：

1. **命名失准**：`packages/agy-plugin` 容易误导外部开源开发者认为 Cartex 是 Antigravity 专属工具；
2. **策略内核与单宿主协议耦合**：约 47KB 宿主无关的治理门禁逻辑直接使用 Antigravity 的 camelCase 类型作为内部表示，Claude Code 只能通过 `if (host === "claude")` 硬编码中转；
3. **模板双源漂移**：`packages/cli/src/setup.ts` 与 `packages/agy-plugin/assets/` 各自维护一份 `SKILL.md` / `AGENTS.md`。

## 决策

1. **引入 `packages/hosts`（`@cartex/hosts`）与 `HostAdapter` SPI**：
   - 建立对称于 `@cartex/probes` `LanguageProbe` SPI 的多宿主扩展接口 `HostAdapter`（支持 `hooks?`、`setup?`、`bundle?` 可选分面）；
   - 抽离 100% 宿主无关的 **Canonical Hook IR**（分离 `modelContext` 与 `userNoticeMarkdown`）与 **Governance Policy Core**；
   - 所有 7 大终端均为平等的 `HostAdapter` 实现；`SKILL.md` / `AGENTS.md` / `cartex.mdc` 统一收口于 `packages/hosts/src/core/templates.ts` 单一真相源。
2. **明确 4 层无环分层（`layer: host`）**：
   - `hosts` 与 `cli` 均归属 `layer: host`（`mcp` 与 `canvas` 留在 `layer: interface`）；
   - 保留 `interface-below-host` 规则，并新增 `cli-is-entrypoint`（禁止 `hosts` 反向依赖 `cli`），形成 `core → probes/infer/eval → mcp/canvas → hosts → cli` 严格 DAG；
   - `packages/hosts` 严禁依赖 `@cartex/core`。
3. **工作区指针按宿主能力门控**：
   - `HostAdapter` 显式声明 `supportsWorkspacePointer`：`antigravity` 允许写入全局活跃工作区指针，`claude-code` 默认不写入 `~/.cache/cartex/active-workspace.json`（仅在显式 `CARTEX_DATA_DIR` 下写入），彻底消除 Orca 多 worktree 串台。
4. **旧节点 `agy-plugin` 演进处理（遵守 ADR-0002）**：
   - 将旧 `agy-plugin` 节点置为 `deprecated` 并清空其 `paths` 与旧边，物理移除 `packages/agy-plugin/` 目录，保留历史批注与时间轴演进证据。
