# P2：现实探针与自举对账

> [!NOTE]
> 本文件由 AI 起草，已由人确认（2026-11-29），文末"已确认的决定"记录了开工前的选择。

## 目标

实现 `packages/probes`：从代码确定性地推导出现实图，从 JUnit XML 计算验收覆盖矩阵；并在 Cartex 自己的仓库上跑通"扫描 → 对账"，第一次用现实图检验 `.cartex/`。

## 开工前先读

`AGENTS.md`、`GLOSSARY.md`、`docs/adr/` 全部、`docs/design/reconciliation.md`、`.cartex/` 全部文件。发现矛盾时停下来报告，不要自行取舍。

## 范围

### 先改图

- 在 `.cartex/` 中新增 `cli--depends--probes`（uses: scan, verify），并把 probes 的 `scan` / `verify` 接口描述更新为下文的实际能力；通过 `cartex validate` 后再写代码。
- 为 core 提议 3～5 条验收条款（`confirmed: false`），由人确认。core 的 `verify_cmd` 设为输出 JUnit XML 的 vitest 命令。

### packages/probes（只依赖 core）

1. **scan(repoRoot, intent) → RealityGraph**
   - 文件清单：`git ls-files --cached --others --exclude-standard`，只取源码扩展名（`.ts .tsx .mts .cts .js .jsx .mjs .cjs`）。
   - 认领：按各叶子模块的 `paths` glob 把文件归属到模块；同一文件被多个模块认领时报错；没有被认领的文件进入 `unownedFiles`。
   - 解析 import：静态 import / export from、动态 `import()`、`require()`，**包含 `import type`**（类型依赖也是架构依赖）。解析器见待定 1。
   - 解析目标：相对路径 → 文件 → 所属模块；`@cartex/<包>` 等 workspace 包 → 该包入口文件 → 所属模块；第三方包 → 按外部节点的 `packages` 映射到外部节点；`node:` 内置模块忽略。未建模的第三方包见待定 3。
   - 穿透：引用了其他模块的文件，但该文件不在对方的 `public` 中（包括 `@cartex/core/src/x` 这类子路径引用）。
   - 输出模块级依赖（附带文件与行号证据）、穿透记录、未归属文件、文件总数；写入 `.cartex/.runtime/reality.json`。
2. **verify(repoRoot, intent, nodeId?) → 覆盖矩阵**
   - 运行模块的 `verify_cmd`，读取其 JUnit XML（ADR-0006），按测试名中的 `[AC:<条款ID>]` 关联验收条款。
   - 产出每条条款的通过 / 失败 / 无对应测试，以及每个模块"是否每条条款都有至少一个通过的测试"。
   - 结果写入 `.cartex/.runtime/verify/`。**不修改任何成熟度**（设置 verified 是后续阶段的事）。

### packages/cli

- `cartex scan [--json]`：扫描并对账，输出差异列表、认领覆盖率与可观测比例；存在 `violation` 时退出码非零。
- `cartex verify [node] [--json]`：输出覆盖矩阵。
- `cartex validate --base <git-ref>`：与 Git 基线对比，发现 `nodes/`、`edges/` 下文件被重命名时报 `immutable-id` 错误（补上 ADR-0012 指出的缺口）。

## 完成标准（全部满足才算完成）

1. `pnpm -r typecheck` 与 `pnpm -r test` 全部通过。
2. `packages/probes/test/fixtures/` 下有若干小型代码仓库夹具，用**真实代码**触发对账差异表中的每一行（未声明、未落地、无法观测、穿透、违反规则、依赖已废弃的提供方、未归属文件），以及外部节点经 `packages` 的识别、`import type`、动态 import、文件被多个模块认领。
3. `cartex scan` 在本仓库上：`cli → core` 被识别为已落地依赖；没有任何 `violation`；`mcp--depends--canvas`、`infer/eval--depends--llm` 被列为无法观测；输出认领覆盖率。
4. core 的每条已确认验收条款都有至少一个带 `[AC:…]` 标记且通过的测试，`cartex verify core` 显示全部覆盖。
5. `cartex validate --base HEAD` 在一个重命名了节点文件的临时仓库中返回非零并指出旧 ID 与新 ID。
6. probes 只依赖 core；没有修改任何节点的成熟度。
7. 新术语写入 `GLOSSARY.md`，难以逆转的决定写成 ADR；以一个或多个 commit 提交。

## 已确认的决定

1. **import 解析器**：用 `oxc-parser`。TypeScript 7 没有 JS 编译器 API，Node 的类型擦除会删掉 `import type`（ADR-0016）。
2. **测试文件归属**：认领给所属模块，在各模块的 `paths` 中加入 `test/**`，不在 schema 中新增扫描范围配置。
3. **未建模的第三方包**：忽略，只在 `cartex scan --json` 中列为 `unmappedPackages`，不参与对账。
4. **core 的验收条款**：AI 起草（`confirmed: false`），由人逐条确认。
