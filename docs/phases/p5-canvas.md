# P5：架构画布（React Flow + ELK + MCP App）

> [!NOTE]
> 本文件由 AI 起草，全部待确认项已由人确认（2026-11-29），见文末"已确认的决定"。

## 目标

先完成并归档 `elk-nested-layout` 探索（验证无 Worker 同步版 `elkjs` 在 200 节点嵌套图与单文件打包约束下的表现），再实现 `packages/canvas`：基于 React Flow + ELK 构建可视化架构画布，通过 `HostBridge` 运行在 Antigravity MCP App（侧边栏 / 全页视图）与开发预览模式中，产出单文件 HTML 产物 `packages/canvas/dist/canvas.html` 供已锁定的 `packages/mcp` 通过 `ui://cartex/canvas.html` 自动挂载。

## 开工前先读

`AGENTS.md`、`GLOSSARY.md`、`docs/adr/0001`～`0018`、`docs/design/reconciliation.md`、`spikes/ext-apps-in-agy/CONCLUSION.md` 与 `app/app.js`（仅参考已验证的宿主协议用法，严禁在正式包中引用 `spikes/` 代码）、`.cartex/` 全部文件。注意 `.cartex/system.yaml` 规则 `canvas-stays-light`（`canvas` 严禁依赖 `probes`、`infer`、`eval`），且 `core`、`probes`、`infer`、`eval`、`mcp` 均为 `locked` 状态。

## 范围

### 阶段 0：完成 `elk-nested-layout` 探索

- 在 `spikes/elk-nested-layout/` 中使用同步版 `elkjs` 对 3 组样本（本仓 14 节点、合成 50 节点嵌套图、合成 200 节点多层嵌套图）做布局基准测试：测量计算耗时、边交叉与嵌套可读性、无 Web Worker（沙箱 iframe CSP 兼容）运行情况及打包后体积占比。
- 产出 `spikes/elk-nested-layout/CONCLUSION.md`，将 `.cartex/nodes/elk-nested-layout.yaml` 置为 `concluded` 并记录结论与证据路径。

### 先改图

- 更新 `.cartex/nodes/canvas.yaml`：
  - `paths` 扩充为 `["packages/canvas/src/**", "packages/canvas/test/**", "packages/canvas/vitest.config.ts"]`；
  - 明确 `bundle` 接口（单文件 HTML 产物 `packages/canvas/dist/canvas.html`，供 `mcp` 经 `via: data` 挂载）；
  - 起草 `verify_cmd` 与 `canvas-1`～`canvas-5` 验收条款（`confirmed: false`，待人确认）。
- `packages/canvas/src/` 中通过 `import type` 引用 `@cartex/core` 与 `@cartex/mcp` 的纯类型契约（`McpAppToolProtocol`、`CanvasState` 等）：既让 `probes.scan` 观测到 `canvas--depends--core` 与 `canvas--depends--mcp` 已落地（ADR-0016 包含 `import type`），又确保浏览器打包零 Node / 原生模块污染；通过 `@modelcontextprotocol/ext-apps` 瘦身入口落地 `canvas--depends--agy-host`。
- 通过 `cartex validate .cartex` 后再写正式代码。

### packages/canvas（依赖 core、mcp[type-only]、agy-host；严禁依赖 probes/infer/eval）

1. **`HostBridge` 宿主桥接层**
   - `McpAppHostBridge`：封装 `@modelcontextprotocol/ext-apps` 的 `App`（避免 `app-with-deps` 膨胀），提供类型安全的 `callAppTool`（对接 7 个 `cartex_app_*` 工具）、每 2 秒增量轮询 `cartex_app_get_state`（连接一次长期存活，遵循 `ext-apps-in-agy` 结论）、`updateModelContext`（上下文胶囊，支持文本 + `.cartex/` `resourceLink`）、`sendMessage`（发到本会话或派发到新会话）、`openFile`（`com.google.antigravity/toggle-aux-pane`）与宿主主题/CSS 变量同步。
   - `MockHostBridge` / 本地预览桥接：支持 Vitest 离线组件与交互测试及浏览器独立预览。
   - 响应式容器适配：不依赖 `displayMode`（侧边栏中仍报 `inline`），按容器宽度自动切换紧凑侧边栏布局与宽屏全页布局。

2. **图模型转换、ELK 嵌套布局与持久化**
   - 将 `CanvasState`（`nodes`、`edges`、`alignment`、`reconcile`、`proposals`）转换为 React Flow 节点与边：
     - 4 种节点样式区分（`module` 含 5 种成熟度色标与待审 `reviewed: false` 徽章、`data`、`external`、`spike`）；
     - 嵌套模块展开/折叠与折叠后汇总依赖边；
     - 边箭头统一为 `使用方 → 提供方`（ADR-0001），用样式与标签表达 `flow`、`accesses.mode`、未对齐（`misaligned`）与对账差异。
   - 优先使用 `.cartex/layout.json` 中已保存坐标，无坐标节点由 ELK 自动布局；用户拖拽节点或切换折叠态后防抖调用 `cartex_app_save_layout`。
   - 响应 `CanvasState.focusRequest`（及 `ontoolresult`），平滑聚焦并高亮 AI 通过 `cartex_canvas(focus, mode)` 指定的节点与视图。

3. **4 种视图模式与筛选**
   - `overview`：全局架构拓扑、维度（`axes`）筛选与着色、里程碑达成进度条。
   - `impact`：点击节点或接口高亮一跳直接使用方（`stale` / `misaligned`）与更远可能受影响节点。
   - `diff`：叠加最近 `reconcile` 差异（未声明依赖、未落地依赖、无法观测依赖、穿透、违规红线）与认领覆盖率。
   - `proposals`：高亮待审（`pending`）与已先生效待阅（`applied`）提议涉及的节点与边。

4. **人权治理侧边栏（全量对接 `mcp#app-tools`）**
   - **提议审阅**：查看提议理由与归一化 `ops` 列表，支持全部批准、勾选 `opIndices` 部分批准、驳回、以及对 `applied` 提议一键撤回（含冲突提示）。
   - **节点治理**：锁定（`lock`）、解冻（`unlock`）、废弃（`deprecate`）、确认无影响恢复锁定（`confirm_no_impact`）、逐条勾选确认验收条款（`confirm_criterion`）、标记已阅（`mark_reviewed`）。
   - **批注与宿主协作**：查看/创建/回复/关闭（`closed`/`wontfix`）/重开批注；一键把节点或批注附为上下文胶囊、发到本会话、派发到新会话；点击源码/契约/文档路径在宿主打开文件。

5. **单文件 HTML 产物与 MCP 端到端联调**
   - `pnpm --filter @cartex/canvas build` 产出单文件 `packages/canvas/dist/canvas.html`（体积严格 < 10 MiB，目标 < 3 MiB），内联全部 JS 与 CSS，零外部 CDN 请求。
   - `packages/mcp` 的 `loadCanvasHtml` 自动发现并挂载 `packages/canvas/dist/canvas.html`（通过 `ui://cartex/canvas.html` 返回正式画布而非占位页）。

## 完成标准（全部满足才算完成）

1. `spikes/elk-nested-layout/CONCLUSION.md` 完成 14 / 50 / 200 节点实测并归档，`elk-nested-layout.yaml` 置为 `concluded`。
2. `pnpm --filter @cartex/canvas build` 产出单文件 `packages/canvas/dist/canvas.html`（< 10 MiB，无外部资源请求），且 `packages/mcp` 冒烟测试验证 `readResource("ui://cartex/canvas.html")` 自动加载到正式画布。
3. `pnpm -r typecheck` 与 `pnpm -r test` 全部通过；`packages/canvas` 覆盖 `HostBridge` 轮询与人权调用、ELK 嵌套布局与折叠汇总、4 种视图模式、提议审阅（全部/部分/驳回/撤回）、成熟度与条款确认、批注治理与布局保存，带 `[AC:canvas-*]` 标记。
4. `cartex validate .cartex` 与 `cartex scan` 在本仓库上退出码均为 0，零违规；`canvas → core / mcp / agy-host` 全部识别为已落地依赖，且严格遵守 `canvas-stays-light` 规则；`cartex verify canvas` 全部条款覆盖。
5. 补齐 `canvas#bundle` L2 契约文件，按逻辑拆分为清晰 commit。

## 已确认的决定

1. **单文件 HTML 打包工具**：采用 `esbuild` + 轻量构建脚本（将 JS 与 CSS 内联到 `packages/canvas/dist/canvas.html`，复用仓库已有工具链，零新增 Vite/Rollup 依赖）。
2. **独立 Web 模式（`cartex ui`，ADR-0009）排期**：P5 交付 `HostBridge` 抽象 + Antigravity MCP App 正式画布 + 本地开发预览页；带独立鉴权隔离的 HTTP Web Server 留至 P5.5 / P6。
3. **保持 `mcp` 锁定**：P5 全量复用已锁定的 7 个 `app-tools`（聚焦可视化、对账、提议审阅、成熟度与条款治理、批注与派发 AI），不解锁 `mcp`。
4. **先执行 `elk-nested-layout` Spike**：先在 `spikes/elk-nested-layout/` 完成 14 / 50 / 200 节点实测并归档为 `concluded`，再写 `packages/canvas` 正式代码。
