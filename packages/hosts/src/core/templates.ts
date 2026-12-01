// 单一真相源（Single Source of Truth）：供全部 7 端项目配置与双原生插件共享的治理规则与 Skill 模板（ADR-0020）。

/** Antigravity 常驻规则（无 YAML frontmatter，纯 Markdown）。 */
export const CARTEX_RULES_MD = `# Cartex 架构治理常驻规则

- **禁止直接编辑 \`.cartex/\`（含 \`.cartex/.runtime/\`）**：尚无 \`.cartex/\` 的仓库请通过 \`cartex_infer\`（\`prepare\` → \`apply\`）冷启动建图；已有意图图的变更一律通过 \`cartex_propose\` 提交提议，讨论与标注必须通过 \`cartex_note\`。
- **先看切片再改代码**：修改任何模块前，先调用 \`cartex_slice\` 获取该模块的上下文切片（原则、规则、领地、公开入口、直接相邻接口与验收条款）；涉及对外契约变更前，先调用 \`cartex_impact\` 评估影响范围。
- **尊重锁定边界与待审提议**：对 \`locked\` / \`verified\` / \`stale\` 模块的边界或契约提议须先由人在 Cartex 画布审批，审批前不得提前写入受影响源码。
- **变更后探针验真**：完成代码或测试修改后，调用 \`cartex_verify\` 运行探针与验收测试；不得自行宣称模块已验证（\`verified\` 只能由探针设置）。
`;

/** 统一 Cartex Skill（含 name: cartex YAML frontmatter，融合完整 6 步工作流与多终端画布命令）。 */
export const CARTEX_SKILL_MD = `---
name: cartex
description: >-
  Use Cartex MCP tools to inspect the project architecture map, read module
  context slices, analyze contract impact, propose intent graph changes, verify
  modules with probes, and open the interactive Cartex Canvas.
---

# Cartex 工作流技能

Cartex 是人与 AI Agent 共用的架构地图：它维护项目意图图（\`.cartex/\`），将其与代码推导出的现实图对账，并通过 MCP 工具与画布提供治理闭环。

## 冷启动建图（尚无 \`.cartex/\` 的仓库）

1. **提取确定性骨架**：调用 \`cartex_infer(action: "prepare")\` 获取候选单元（含 \`subDirSummary\`）、单元间引用计数、候选外部包与核心文档标题。
2. **语义精化与落盘**：依据骨架与文档组织模块分层（支持任意深度的纯容器 \`parent\` 嵌套），调用 \`cartex_infer(action: "apply", refinement: ...)\` 校验落盘并自动生成现实图快照。
   - **不可绕过的治理硬门禁**：若目标仓库已存在任意非 \`draft\` 模块、\`origin: human\` 节点/边、\`author: human\` 批注、\`contracts/\` 或 \`milestones/\`，即使 \`force: true\` 也会被硬拒绝；请改用 \`cartex_propose\`。
3. **画布审阅与锁定**：打开交互画布核对各模块领地（\`paths\`）与依赖，逐个锁定核心模块边界。

## 标准工作流

1. **全局概览（\`cartex_overview\`）**：了解系统结构、节点成熟度、规则、里程碑进度与待审提议。
2. **获取上下文切片（\`cartex_slice\`）**：修改任何模块前先读切片，严格遵守公开入口（\`public\`）与全局依赖规则。
3. **评估影响范围（\`cartex_impact\`）**：变更对外接口或契约前先评估一跳直接使用方（将变为 \`stale\`）与传递影响。
4. **提交架构提议（\`cartex_propose\`）与批注（\`cartex_note\`）**：
   - 绝不直接编辑 \`.cartex/\` 或 \`.cartex/.runtime/\`；
   - 仅涉 \`draft\` 区域先生效后审（可一键撤回）；涉及 \`locked\`/契约/规则/\`verify_cmd\` 先审后生效，审批前不得提前修改受影响源码。
5. **探针验真（\`cartex_verify\`）**：变更代码或测试后运行探针验真（\`verified\` 只能由探针设置）。
6. **架构考古与演进对比（\`cartex_history\`）**：只读查询 Git 架构提交列表（\`list\`）、任意两帧含 \`WORKING\` 的语义与契约 Diff（\`diff\`）、单模块完整生命史（\`node_timeline\`）及历史帧快照（\`snapshot\`），辅助重构溯源、回归排查与撰写 Release Notes。
7. **多终端交互画布（\`cartex_canvas\` / \`npx cartex serve\`）**：
   - **Antigravity**：直接调用 \`cartex_canvas\` 在侧边栏内嵌画布审阅；
   - **Orca**：调用 \`cartex_canvas\` 获取只读预览链接，或运行 \`npx cartex serve\` 后在 Orca 嵌入式浏览器打开：
     \`orca tab create --url "<url>" --split right --json\`
   - **Claude Code / Cursor / Codex / VS Code / ChatGPT Desktop**：在本地终端运行 \`npx cartex serve\` 打开人权治理画布（所有 \`cartex_app_*\` 仅画布可调用，模型不得直接调用）。
`;

/** Cursor 项目级规则文件（.cursor/rules/cartex.mdc）。 */
export const CURSOR_RULE_MDC = `---
description: Cartex architecture governance rules for repositories with .cartex/
alwaysApply: true
---

# Cartex Architecture Governance

- Never directly edit \`.cartex/\` or \`.cartex/.runtime/\`. Use \`cartex_propose\` for intent graph changes, \`cartex_note\` for annotations, and \`cartex_infer\` for cold-start initialization.
- Always call \`cartex_slice(nodeId)\` before modifying a module, and \`cartex_impact(target)\` before changing exported contracts.
- Do not modify source code belonging to a module with a pending \`locked\` proposal until a human approves it on the Cartex Canvas (\`npx cartex serve\`).
- Run \`cartex_verify\` after code or test edits; only deterministic probes may mark a module \`verified\`.
`;
