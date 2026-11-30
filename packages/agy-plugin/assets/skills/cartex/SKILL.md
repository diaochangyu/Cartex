---
name: cartex
description: >-
  Use Cartex MCP tools to inspect the project architecture map, read module
  context slices, analyze contract impact, propose intent graph changes, verify
  modules with probes, and open the interactive Cartex Canvas.
---

# Cartex 工作流技能

Cartex 是人与 AI Agent 共用的架构地图：它维护项目意图图（`.cartex/`），将其与代码推导出的现实图对账，并通过 MCP 工具与画布提供治理闭环。

## 冷启动建图（尚无 `.cartex/` 的仓库）

1. **提取确定性骨架**：调用 `cartex_infer(action: "prepare")` 获取候选单元（含 `subDirSummary`）、单元间引用计数、候选外部包与核心文档标题。
2. **语义精化与落盘**：依据骨架与文档组织模块分层（支持任意深度的纯容器 `parent` 嵌套——父容器 `unitIds: []`，叶子用 `unitIds` + 可选 `subDirs`/`shallowDirs` 认领源码），调用 `cartex_infer(action: "apply", refinement: ...)` 校验落盘并自动生成现实图快照。
   - **不可绕过的治理硬门禁**：若目标仓库已存在任意非 `draft` 模块、`origin: human` 节点/边、`author: human` 批注、`contracts/` 或 `milestones/`，即使 `force: true` 也会被硬拒绝；请改用 `cartex_propose`。
3. **画布审阅与锁定**：调用 `cartex_canvas` 打开交互画布，引导用户核对各模块领地（`paths`）与依赖，逐个锁定核心模块边界。

## 标准工作流

1. **全局概览（`cartex_overview`）**
   - 了解系统名称、节点成熟度分布（`draft` / `locked` / `verified` / `stale` / `deprecated`）、原则与规则、里程碑进度及当前待审提议。
   - 若仓库尚无 `.cartex/`，按上述冷启动 3 步流使用 `cartex_infer` 建图。

2. **获取上下文切片（`cartex_slice`）**
   - 修改任何模块之前，调用 `cartex_slice` 读取该模块的完整上下文切片：置顶原则与规则、领地（`paths`）、公开入口（`public`）、直接相邻接口及契约等级、未关闭批注与验收条款。
   - 严格遵守模块公开入口与全局依赖规则，不穿透引用其他模块内部文件。

3. **评估影响范围（`cartex_impact`）**
   - 准备修改模块对外接口或契约时，先调用 `cartex_impact` 查看一跳直接使用方（已锁定节点将变为 `stale`，`draft` 节点将标为未对齐）与更远可能受影响范围。

4. **提交架构提议（`cartex_propose`）与批注（`cartex_note`）**
   - 绝不直接编辑 `.cartex/` 或 `.cartex/.runtime/` 文件（会被 `PreToolUse` Hook 拦截）。
   - 使用 `cartex_propose` 提交结构化操作：
     - **仅涉 `draft` 区域**：先生效后审，立即可继续开发，人可在画布一键撤回。
     - **涉及 `locked` 及以上节点、契约、规则、`verify_cmd`、`data`/`external` 节点**：先审后生效，写入 `.cartex/.runtime/proposals/` 等待人在画布批准，批准前 Hook 会阻塞受影响模块的源码写入。
   - 需要与人讨论或记录待办时，使用 `cartex_note`（支持挂载到 `{ system: true }` 系统全局、节点、接口、验收条款或依赖；AI 只能将批注标为 `addressed`，不能直接关闭）。

5. **探针验真（`cartex_verify`）**
   - 完成实现与测试后，调用 `cartex_verify` 执行静态扫描对账与 `verify_cmd` 验收测试（测试名使用 `[AC:<条款ID>]` 标记）。
   - 只有所有条款覆盖、无阻止变绿的差异且验证命令成功时，探针才会将 `locked` / `stale` 模块置为 `verified`；验证失败时 `verified` 自动退回 `locked`。

6. **打开画布审阅（`cartex_canvas`）**
   - 需要人在侧边栏画布中审阅待审提议、执行锁定/解冻/废弃、确认验收条款或查看差异时，调用 `cartex_canvas` 聚焦对应节点与视图模式（`overview` / `impact` / `diff` / `proposals`）。
   - 注意：所有 `cartex_app_*` 工具仅画布可调用，模型不得直接调用。
