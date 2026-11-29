# P4：MCP Server（AI 工具、画布治理工具与分发打包）

> [!NOTE]
> 本文件由 AI 起草，全部待确认项已由人确认（2026-11-29），见文末"已确认的决定"。

## 目标

实现 `packages/mcp`：以 stdio MCP Server 暴露 AI 可调用的 7 个架构工具、仅画布可调用的治理与轮询工具（`visibility: ["app"]`），以及 `ui://cartex/canvas.html` 资源挂载；落盘提议按区域生效与哈希基线校验（ADR-0007）、探针验真与过期传播（ADR-0003 / ADR-0005 / ADR-0013），并完成分发边界的 esbuild 打包与端到端冒烟测试（ADR-0011）。

## 开工前先读

`AGENTS.md`、`GLOSSARY.md`、`docs/adr/0001`～`0017`、`docs/design/reconciliation.md`、`spikes/ext-apps-in-agy/CONCLUSION.md` 与 `server.mjs`（仅参考已验证的 ext-apps 协议用法，严禁在正式包中引用 `spikes/` 代码）、`.cartex/` 全部文件。`core`、`probes`、`infer`、`eval` 已是 `locked` 状态，任何对已锁定契约的增补或修改须先经人批准。

## 范围

### 先改图

1. **补齐 `mcp` 节点与依赖**（先改 `.cartex/` 并通过 `cartex validate`，再写代码）：
   - 更新 `.cartex/edges/mcp--depends--probes.yaml`：`uses` 从 `[verify]` 扩充为 `[scan, verify]`（`cartex_verify` 判定能否变绿前必须执行 `scan` + `reconcile`），并重新对齐指纹。
   - 更新 `.cartex/nodes/mcp.yaml`：
     - `paths` 扩充为 `["packages/mcp/src/**", "packages/mcp/test/**", "packages/mcp/vitest.config.ts"]`；
     - 细化 `model-tools` 与 `app-tools` 接口描述（并在本阶段收尾时补齐 L2 契约）；
     - 起草 `mcp` 的 `verify_cmd` 与验收条款（`confirmed: false`，待人确认）。
   - 若人批准下文的 `core#store` / `core#schema` 增补项，则先更新对应 `.cartex/contracts/core/` 契约文件与依赖指纹，再改代码。

### packages/mcp（依赖 core、probes、canvas[data]、agy-host[implements]）

1. **AI 可调用的 7 个工具（`model-tools`）**
   - `cartex_overview`：输出系统概览（原则与规则、节点清单及成熟度/契约等级、依赖与未对齐状态、里程碑进度、待审提议数、未关闭批注数、最近对账摘要）；支持按 `milestone` / `maturity` / `axis` 筛选。
   - `cartex_slice`：调用 `core.slice` + `core.renderSliceMarkdown` 输出指定节点的上下文切片（原则与规则置顶），附带关联待审提议与未对齐提醒。
   - `cartex_impact`：调用 `core.impact` 计算修改 `nodeId` 或 `nodeId#interfaceId` 的影响范围（直接使用方 `stale` / `misaligned` 与更远使用方 `mayBeAffected`）。
   - `cartex_propose`：接收一组修改操作（`ops`）、理由（`reason`）及可选 `baseHashes`：
     - 内存预演全部操作并运行 `core.validate`，有任何 error（违反规则、悬空连线、未知接口、试图修改 ID/来源、AI 试图直接设置 `locked`/`verified`/`deprecated` 等）则直接拒绝；
     - 按区域判定（ADR-0007）：仅涉 `draft` 区域先生效后审（立即落盘、标记 `origin: ai` / `reviewed: false`、记录回滚快照与哈希）；涉及 `locked` 及以上节点、契约或规则则先审后生效（仅存 `.cartex/.runtime/proposals/<id>.json`）。
   - `cartex_note`：创建批注（`author: "ai"`、`status: "open"`）、追加回复、或将批注标记为 `addressed`；硬性拒绝 AI 将批注置为 `closed` 或 `wontfix`。
   - `cartex_verify`：运行探针验真（指定单个模块或全部声明了 `verify_cmd` 的模块）：执行 `probes.scan` + `core.reconcile` 与 `probes.verify`，写回 `.cartex/.runtime/` 快照，并按成熟度规则落盘 `verified` / 退回 `locked` / 传播 `stale`（详见第 4 节）。
   - `cartex_canvas`：挂载 `_meta.ui.resourceUri: "ui://cartex/canvas.html"` 与 `_meta["com.google.antigravity/ui"].entrypoints`（`aux_pane` + `global`），接受 `focus` / `mode` 参数，返回状态摘要与 `structuredContent` 驱动画布聚焦。

2. **仅画布可调用的工具（`app-tools`，`_meta: { ui: { visibility: ["app"] } }`，ADR-0009）**
   - `cartex_app_get_state`：增量版本号轮询（`sinceVersion?: number`）。版本号未变返回 `{ changed: false, version }`（避免首次轮询误报）；变化时返回完整画布状态快照（意图图、对齐报告、最新对账/覆盖矩阵、待审与已生效待阅提议、里程碑进度、`layout.json`）。
   - `cartex_app_review_proposal`：审阅提议，支持 `approve`（全部批准）、`approve_partial`（按 `opIndices` 部分批准）、`reject`（驳回）、`revert`（对已先生效的 `draft` 提议一键撤回）。落盘前校验 `baseHashes` 基线，撤回前校验 `appliedHashes` 防覆盖；批准契约变更后自动触发过期传播。
   - `cartex_app_set_maturity`：锁定（`draft → locked`，校验无未确认验收条款与 `validate` 零错）、解冻（`locked/verified/stale → draft`）、废弃（`* → deprecated`，并对直接使用方传播 `stale`）、确认无影响恢复锁定（`stale → locked`，按 ADR-0013 重新对齐该节点作为使用方的未对齐依赖指纹）。拒绝直接设为 `verified` 或 `stale`。
   - `cartex_app_confirm_criterion`：确认或取消确认模块的验收条款（`confirmed: true | false`）。
   - `cartex_app_update_note`：人创建批注（`author: "human"`）、追加回复、关闭（`closed` / `wontfix`）或重新打开（`open`）。
   - `cartex_app_save_layout`：保存视觉布局到 `.cartex/layout.json` 并递增版本号。
   - `cartex_app_mark_reviewed`：将节点或依赖标记为 `reviewed: true`（便于审阅 `origin: inferred` 草稿与已生效的 `draft` 提议）。

3. **提议按区域生效与文件哈希基线校验（ADR-0007）**
   - 提议持久化于 `.cartex/.runtime/proposals/<id>.json`（不入 Git）。
   - 文件哈希统一取文件内容（规范化换行）的 sha256 前 12 位，不存在的文件记为 `"absent"`。
   - `pending` 提议批准落盘前，若任一基线文件哈希已变化，拒绝批准并列出过期文件，要求 AI 重新生成提议。
   - `applied`（`draft` 区先生效）提议记录 `rollbackSnapshots` 与 `appliedHashes`，支持在无后续冲突修改时一键撤回到原状。

4. **探针验真与过期传播落盘（ADR-0003、ADR-0005、ADR-0013）**
   - **过期传播（`stale`）**：当契约指纹变化（如批准修改接口/契约的提议，或 `cartex_verify` / 状态刷新检测到 `alignmentReport.shouldBeStale` 非空），自动将 `shouldBeStale` 中当前为 `locked` / `verified` 的直接使用方落盘为 `stale`；`draft` 使用方保持 `draft`，只标记未对齐。
   - **验真变绿（`verified`）**：仅对 `locked` / `verified` / `stale` 模块生效；须同时满足：`validate` 零 error、无认领冲突、`reconcile.blockedFromVerified` 不含该节点、`matrix.complete === true`、且全部验收条款已确认（至少 1 条）。满足后置为 `verified`；若原为 `stale` 则同时重新对齐其作为使用方的依赖指纹。
   - **失败退回（`locked`）**：原为 `verified` 的模块若验证未通过（测试失败、条款未覆盖或出现阻断性对账差异），自动退回 `locked`。`draft` / `deprecated` 模块永不因探针改变成熟度。

5. **`ui://` 资源挂载与分发边界打包（ADR-0011）**
   - 注册 `ui://cartex/canvas.html`（MIME：`text/html;profile=mcp-app`，`_meta: { ui: { prefersBorder: false } }`）。
   - HTML 加载优先级：`CARTEX_CANVAS_HTML` 环境变量 → `packages/canvas/dist/canvas.html`（P5 产物）→ 内置最小占位页（通过 MCP App 协议调用 `cartex_app_get_state` 展示只读概览与提议状态，确保 P4 可独立在 agy 侧边栏验通）。
   - `packages/mcp` 提供 `build` 脚本，使用 `esbuild` 将 stdio 入口打为单文件 `packages/mcp/dist/server.mjs`（ESM，Node ≥ 22.18）；`dist/` 加入 `.gitignore`。

## 完成标准（全部满足才算完成）

1. `pnpm -r typecheck` 与 `pnpm -r test` 全部通过（覆盖全部 7 个 model 工具、全部 app 工具、draft/locked 双区提议与哈希过期、一键撤回、部分批准、过期传播、探针验真变绿与失败退回、权限拒绝）。
2. `cartex validate .cartex` 与 `cartex scan` 在本仓库上退出码均为 0，零违规。
3. `pnpm --filter @cartex/mcp build` 成功产出 `packages/mcp/dist/server.mjs`，并通过真实 stdio 子进程冒烟测试（使用 MCP Client 连接打包后的 `dist/server.mjs`，完成 `listTools`、`readResource("ui://cartex/canvas.html")`、model 工具与 app 工具端到端调用）。
4. `mcp` 的每条验收条款都有至少一个带 `[AC:…]` 标记且通过的测试，`cartex verify mcp` 显示全部覆盖；补齐 `mcp#model-tools` 与 `mcp#app-tools` 的 L2 契约文件供人审阅。
5. 包边界测试通过（严禁引用 `spikes/` 或跨包内部文件）；新术语写入 `GLOSSARY.md`，难以逆转的决定写成 ADR；按逻辑拆分为清晰 commit。

## 已确认的决定

1. **已锁定 `core` 契约增补（已批准）**：
   - `core#store` 增补 `deleteEdge(id)` 与 `deleteNode(id)`，保持 `intent-store` 由 `core` 独占读写的不变量；
   - `core#schema` 增补跨包共享类型（`Proposal`、`ProposalOp`、`ProposalStatus`、`ProposalZone`、`LayoutData`、`CanvasState` 等），供 `mcp`、P5 `canvas` 与 P6 `agy-plugin` 共用。
   - 更新 `.cartex/edges/mcp--depends--probes.yaml` 将 `uses` 扩充为 `[scan, verify]` 并重新对齐指纹。
2. **提议区域判定边界**：
   - 新建 `draft` 节点带初始 L0 接口归入 `draft` 区（先生效后审）；修改**已有**节点的 `interfaces` 或触及 `contracts/**` 归入 `locked` 区（先审后生效）；
   - 修改已有 `data` / `external` 节点一律归入 `locked` 区（先审后生效）。
3. **空验收条款的锁定与变绿边界**：
   - 存在 `confirmed: false` 条款时禁止锁定；允许人锁定 `criteria: []` 的模块，但 `cartex_verify` 要求**至少 1 条已确认条款**且测试全部覆盖才可自动变绿（`verified`）。
4. **`cartex_propose` 的 `baseHashes`**：
   - 允许 AI 省略 `baseHashes`（由服务端受理时按当前磁盘状态自动采集并固化，后续人批准 `pending` 提议落盘前严格校验未过期）；若 AI 显式传入则在受理时立即校验。
5. **`oxc-parser` 原生依赖的 esbuild 打包策略**：
   - 打包 `packages/mcp/dist/server.mjs` 时仅将原生模块 `oxc-parser` 标为 `--external:oxc-parser`（运行时从 `node_modules` 解析），其余全部 JS 依赖打入单文件，并通过真实 stdio 子进程冒烟测试验证。
