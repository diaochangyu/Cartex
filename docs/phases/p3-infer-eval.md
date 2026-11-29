# P3：反向生成与自动评测

> [!NOTE]
> 本文件由 AI 起草，全部待定项已由人确认（2026-11-29）。

## 目标

实现 `packages/infer` 与 `packages/eval`，打通无界面闭环里程碑 `m1-headless`：对已有 TypeScript 仓库反向生成 `origin: inferred` 的 `.cartex/` 草稿（确定性骨架 + 宿主 Agent 命名、合并拆分与文档链接，绝不凭空造边），并用三层指标自动评测，在第 1 级基准仓库 `tldraw/tldraw` 上跑通，最后补齐 `m1-headless` 四模块的 L2 契约供人确认锁定。

## 开工前先读

`AGENTS.md`、`GLOSSARY.md`、`docs/adr/` 全部、`docs/design/reconciliation.md`、`.cartex/` 全部文件。发现矛盾时停下来报告，不要自行取舍。

## 范围

### 先改图

1. **核心与探针接口扩充**：
   - `core#schema`：`ModuleNode` 与 `System` 支持可选 `docs: [{ path, anchor?, summary? }]` 文档链接；新增跨包共享的 `FileGraph`、`LlmCompleter`、反向生成任务包与结果类型、三层评测任务包与报告类型。
   - `probes#scan`：新增导出确定性的文件级扫描 `scanFileGraph(repoRoot)`（在尚无意图图时输出源文件、文档文件及 Markdown 标题锚点、workspace 包、解析后的文件级引用与第三方包引用）。
   - `llm` 节点描述明确为：由宿主 Agent / 独立子代理（经任务包协议）或注入的 `LlmCompleter` 提供结构化生成，Cartex 不内置 HTTP 模型 SDK 或 API Key 管理。
2. **补齐依赖与路径**：
   - 更新 `infer--depends--core` 与 `eval--depends--core` 的 `uses` 为 `[schema, store, graph, reconcile]`。
   - 新增 `cli--depends--infer`（`uses: [infer]`）与 `cli--depends--eval`（`uses: [run]`），更新 `cli#commands` 描述。
   - `infer`、`eval` 的 `paths` 纳入各自的 `test/**` 与 `vitest.config.ts`，起草 `probes`、`infer`、`eval` 的验收条款（`confirmed: false`）与 `verify_cmd`。
3. 通过 `cartex validate` 后再写代码。

### packages/infer（依赖 core、probes、llm）

1. **确定性骨架（skeleton）**：
   - 调用 `probes.scanFileGraph(repoRoot)` 获取仓库源码文件、workspace 包边界、目录层级、文档标题索引与文件级依赖。
   - 生成互不重叠的初始候选单元（monorepo 按 workspace 包划分，保留子目录统计供拆分；单包仓库按顶层源码目录划分），提取公开入口与单元间引用计数。
2. **宿主 Agent 协作精化协议（Task Packet）+ 启发式直出**：
   - **任务包模式（零 API Key）**：`prepareInferTask(repoRoot)` 导出结构化骨架与输出 JSON Schema，交由宿主 Agent（或子代理）填写模块合并/拆分、ID 与显示名、职责 `summary`、维度 `axes` 与候选 `rules`、文档链接 `docs`、L0 接口描述及有架构意义的外部包筛选；也支持在代码中直接传入 `LlmCompleter` 回调一步跑完。
   - **启发式直出**：未提供 Agent 精化结果时，直接基于 workspace 包名、`package.json` description、README 首段与导出符号生成合法的初始草稿。
   - 合并/拆分只允许在确定性候选单元的组合上进行，保证 `paths` 互不重叠；无效的 `docs` 链接或锚点自动剔除并记入报告。
3. **确定性连线与落盘（绝不凭空造边）**：
   - 节点确定后，调用 `probes.scan` 确定性推导全部 `depends` 边——精化结构中不包含任何边字段。
   - 候选 `rules` 经 `validate` 检验：与现有代码冲突的候选规则不写入 `system.yaml`，而是转为 `open` 批注（`notes/`）供人审阅，确保产出的 `.cartex/` 通过 `cartex validate`。
   - 所有产出的节点和依赖一律标记 `origin: inferred`、`reviewed: false`、模块 `maturity: draft`，并调用 `store.align("all-edges", "missing")` 建立契约指纹基线。

### packages/eval（依赖 core、probes、infer、llm）

1. **L1 结构正确性（纯确定性）**：
   - `validateDir` 零错误；认领覆盖率（`ownedRatio`）与零认领冲突；每个模块的 `paths` 至少匹配一个真实文件；可观测依赖上 `undeclared === 0` 且 `unrealized === 0`；全部 `docs` 链接的文件与 Markdown `#anchor` 标题真实存在。
2. **L2 与官方文档对齐（独立子代理盲评）**：
   - 导出 `l2-judge-task.json`（仓库架构文档 + 意图图摘要 + 评分 Schema），由**独立于生成者的评判子代理**（不同模型档位或独立全新上下文，记录 `generatorId` 与 `judgeId`）评估模块召回率、职责准确度与分层规则对齐度；若 `judgeId === generatorId` 则在报告中标记警告。
3. **L3 历史变更回放（Git 历史客观真值 + 盲测预测）**：
   - 从 Git 历史抽取最近 N 个有效多文件代码提交，通过 `claimFiles` 将真实改动文件映射为真值模块集合（保存在本地，不写入盲测任务包）：
     - **影响范围命中率（纯确定性）**：改动了某模块公开入口文件的提交中，同次被改动的其他模块落在 `impact(node)` 中的比例。
     - **变更模块预测（独立子代理盲测）**：导出只含提交标题/正文与模块概览的 `l3-predict-task.json`，由子代理预测受影响模块，`eval` 对照本地真值计算 Precision / Recall / F1。

### packages/cli

- `cartex infer <repo> [--out dir] [--emit-task file | --apply file]`：一步启发式生成，或分步导出骨架任务包 / 应用宿主 Agent 的精化结果。
- `cartex eval <repo> [--cartex dir] [--emit-tasks dir | --score dir] [--commits n] [--json]`：直接运行确定性评测（L1 + L3 影响命中率），或配合独立子代理完成三层完整评测；L1 不通过时退出码非零。

### m1-headless L2 契约收尾

- 在 `.cartex/contracts/{core,probes,infer,eval}/` 下补齐四模块各接口的 L2 TypeScript 契约文件，将接口等级升至 `L2` 并重新对齐依赖指纹；验收条款与契约交由人确认后将四模块置为 `locked`。

## 完成标准（全部满足才算完成）

1. `pnpm -r typecheck` 与 `pnpm -r test` 全部通过（单测使用注入的确定性 Mock `LlmCompleter` 与小型 Git 夹具仓库，离线秒级可复现）。
2. `cartex validate .cartex` 与 `cartex scan` 在本仓库上退出码均为 0，零违规。
3. 对测试夹具仓库与本仓库运行 `cartex infer`（启发式与精化两种路径）产出的 `.cartex/` 草稿通过 `eval` L1 全部检查。
4. 浅克隆 `tldraw/tldraw` 到 `.cache/bench/tldraw`（不入 Git），配合独立子代理跑通 `infer`（`--emit-task` → 子代理精化 → `--apply`）与 `eval`（L1 + 独立子代理 L2 盲评 + 独立子代理 L3 PR 盲测回放），产出完整评测报告。
5. `core`、`probes`、`infer`、`eval` 的每条验收条款都有至少一个带 `[AC:…]` 标记且通过的测试，`cartex verify` 全部覆盖；四模块的 `.cartex/contracts/` L2 契约文件齐全并通过校验。
6. 包边界测试通过；`locked` 仅在人确认验收条款与 L2 契约后执行；新术语写入 `GLOSSARY.md`，关键决定写入 `docs/adr/`，按逻辑拆分为清晰的 commit。

## 已确认的决定

1. **宿主 Agent 协作方式**：不内置 HTTP 模型 API 调用、不要求配置 API Key；采用 `--emit-task` / `--apply` 与 `--emit-tasks` / `--score` 任务包协议，直接利用当前 Agent 宿主及其独立子代理完成推理与盲评（代码层保留 `LlmCompleter` 回调接口供单测注入，见 ADR-0017）。
2. **第 1 级基准仓库**：浅克隆 `tldraw/tldraw` 到 `.cache/bench/tldraw`（加入 `.gitignore`）。
3. **文档链接格式**：`ModuleNode` 与 `System` 增加可选 `docs: [{ path, anchor?, summary? }]`，校验文件与 Markdown 标题锚点。
4. **`m1-headless` 收尾**：本阶段一并补齐 `core`、`probes`、`infer`、`eval` 的 L2 契约文件，供人确认后置为 `locked`。
