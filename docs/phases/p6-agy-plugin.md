# P6：Antigravity 插件（MCP 配置、Hooks 门禁与 Cartex Skill）

> [!NOTE]
> 本文件由 AI 起草，全部待确认项已由人确认（2026-11-30），见文末"已确认的决定"。

## 目标

实现 `packages/agy-plugin`：把已锁定的 `packages/mcp`、`packages/canvas` 与 Cartex 治理门禁封装为标准 Antigravity 原生插件包（`plugin.json`、`mcp_config.json`、根目录 `hooks.json`、`rules/AGENTS.md`、`skills/cartex/SKILL.md` 及打包后的 `bin/` 产物），在 Antigravity 宿主中形成"架构感知 → 提议门禁 → 画布审阅 → 探针验真"的完整端到端闭环。

## 开工前先读

`AGENTS.md`、`GLOSSARY.md`、`docs/adr/0001`～`0018`、`.cartex/` 全部文件，以及 Antigravity 插件规范（`plugin/SKILL.md`）。注意 `core`、`probes`、`infer`、`eval`、`mcp`、`canvas` 均已 `locked`。

## 范围

### 先改图

- 更新 `.cartex/nodes/agy-plugin.yaml`：
  - `paths` 明确为 `["packages/agy-plugin/src/**", "packages/agy-plugin/scripts/**", "packages/agy-plugin/test/**", "packages/agy-plugin/vitest.config.ts"]`；
  - 声明公开入口 `public: ["packages/agy-plugin/src/index.ts"]` 与 `plugin` 接口（后续补齐 L2 契约）；
  - 起草 `verify_cmd` 与 `agy-plugin-1`～`agy-plugin-4` 验收条款（`confirmed: false`，待人确认）。
- 在 `packages/agy-plugin/src/` 中显式 `import type` 引用 `@cartex/mcp` 与 `@modelcontextprotocol/ext-apps`，使 `agy-plugin--depends--mcp` 与 `agy-plugin--depends--agy-host` 成为可观测的已落地依赖，同时零运行时冗余。
- 通过 `cartex validate .cartex` 后再写代码。

### packages/agy-plugin（依赖 mcp、agy-host；遵守 layer: host）

1. **Hook 引擎（`src/hooks/`，esbuild 打包为单文件 `dist/plugin/bin/hook.mjs`）**
   - 统一从 `stdin` 读取 Antigravity Hook JSON（camelCase：`workspacePaths[0]` / `cwd` / `toolName` / `toolInput` / `continuationActive`），**不依赖进程 `cwd`**（Antigravity 运行 Hook 时工作目录为 `hooks.json` 所在插件目录）。
   - **`SessionStart`**：定位目标仓库 `.cartex/`；若存在，输出紧凑架构上下文（系统名、原则与规则数、待审提议数、未对齐依赖数、提醒用 `cartex_slice` / `cartex_propose`）；若不存在，提示可用 `cartex infer` 反向生成草稿。
   - **`PreToolUse`（ADR-0007 / ADR-0003 纵深门禁）**：
     1. 拦截写工具（`write_file`、`edit_file`、`replace_file_content`、`multi_replace_file_content`）及 `run_command` 直接写入/修改 `.cartex/**`（**含 `.cartex/.runtime/**`**，防篡改提议快照与现实图），明确提示改用 `cartex_propose` / `cartex_note` / `cartex_verify`；
     2. 拦截模型直接调用 `*cartex_app_*` 工具（跨宿主纵深防线）；
     3. 扫描 `.cartex/.runtime/proposals/*.json` 中的 `pending`（`locked` 区）提议：若待写源码文件归属于正处于待审变更的 `locked` 模块，阻塞写入直到人在画布批准（ADR-0007）。
   - **`Stop`**：首先检查 `continuationActive === true` 立即放行（防死循环）；否则做轻量收尾检查（提示未验证的 `locked` 模块或待审提议）。

2. **Antigravity 原生插件清单与内容（`assets/` → 打包至 `dist/plugin/`）**
   - `plugin.json`：严格使用规范允许的顶层字段（`name: "cartex"`、`displayName: "Cartex"`、`version`、`description`、`suggestedPrompts` 3 条）。
   - `mcp_config.json`：注册 `cartex` stdio MCP Server（指向打包后的 `bin/server.mjs`，并在同目录放置 `bin/canvas.html` 供 `import.meta.url` 自动加载）。
   - **`hooks.json`（位于插件根目录）**：注册 `SessionStart`、`PreToolUse`、`Stop` 三个 Hook，通过 `node` 调用 `bin/hook.mjs`。
   - `rules/AGENTS.md`：无 frontmatter 的常驻精简规则（不直接编辑 `.cartex/`、先 `cartex_slice` 再改代码、变更后跑 `cartex_verify`）。
   - `skills/cartex/SKILL.md`：完整 Cartex 工作流技能文档（含 `overview` → `slice` → `impact` → `propose` → `verify` → `canvas` 标准流程）。

3. **打包与安装脚本（`scripts/build.mjs`、`scripts/install.mjs`）**
   - `pnpm --filter @cartex/agy-plugin build`：依次打包 `hook.mjs`、复制 `packages/mcp/dist/server.mjs` 与 `packages/canvas/dist/canvas.html` 至 `dist/plugin/bin/`、写入所有清单与资源文件，并生成 `dist/plugin/package.json`（声明 `oxc-parser` 运行时依赖，见 ADR-0018 #4）。
   - `scripts/install.mjs [--scope project|global] [--target <dir>]`：一键将构建产物安装到指定目录（默认不自动写入用户全局 `~/.gemini/config/plugins/`）。

## 完成标准（全部满足才算完成）

1. `pnpm --filter @cartex/agy-plugin build` 成功产出完整的 `packages/agy-plugin/dist/plugin/` 目录，包含合法 `plugin.json`、`mcp_config.json`、根目录 `hooks.json`、`rules/AGENTS.md`、`skills/cartex/SKILL.md`、`bin/hook.mjs`、`bin/server.mjs`、`bin/canvas.html`。
2. `pnpm -r typecheck` 与 `pnpm -r test` 全部通过；`packages/agy-plugin` 单测与真实子进程 Hook 测试覆盖 `SessionStart`、`PreToolUse`（拦截直写 `.cartex/` 与 `.cartex/.runtime/`、拦截 `*cartex_app_*`、拦截有待审 `locked` 提议的代码写入、放行正常业务代码）、`Stop`（含 `continuationActive: true` 防死循环）及插件目录结构校验，带 `[AC:agy-plugin-*]` 标记。
3. `cartex validate .cartex` 与 `cartex scan` 在本仓库上退出码均为 0，零违规，认领覆盖率 100%，`agy-plugin → mcp / agy-host` 全部识别为已落地依赖；`cartex verify agy-plugin` 全部条款覆盖。
4. 补齐 `agy-plugin#plugin` L2 契约文件，按逻辑拆分为清晰 commit。

## 已确认的决定

1. **安装方式**：P6 在仓库内完成构建、测试与打包自检（`packages/agy-plugin/dist/plugin/`），并交付 `scripts/install.mjs` 供人按需安装到项目级 `.agents/plugins/cartex` 或全局 `~/.gemini/config/plugins/cartex`，不自动写入全局配置目录。
2. **`Stop` Hook 策略**：默认仅做温和收尾提醒（严格首行检查 `continuationActive === true` 防死循环），强门禁全部由 `PreToolUse` 承担。
3. **MCP Server 工作区发现**：P6 默认沿用 `cwd` / `CARTEX_DIR`（保持已锁定的 `mcp` 契约不动），后续在全局多工作区实测有需要时再增补 MCP `roots/list`。
