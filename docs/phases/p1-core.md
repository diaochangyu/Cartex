# P1：Core 与 CLI

## 目标

把 P0 临时脚本 `scripts/render-mermaid.mjs` 里的读取和检查逻辑，替换为有类型、有测试的 `packages/core`，并提供 `cartex` 命令行。

## 开工前先读

`AGENTS.md`、`GLOSSARY.md`、`docs/adr/0001`～`0009`、`.cartex/` 全部文件。术语和规则以这些文件为准；发现矛盾时停下来报告，不要自行取舍。

## 范围

### packages/core（只能通过 `src/index.ts` 对外导出）

1. **schema**：用 zod 定义 `cartex/v0` 的全部结构：system（axes、rules、principles）、四种节点（module / data / external / spike，按 `kind` 区分）、三种关系（depends / accesses / informs，ID 为 `<from>--<kind>--<to>`）、milestone、note（frontmatter）。导出推导出的 TS 类型。
2. **store**：读取 `.cartex/` 目录为内存模型；按"一实体一文件"写回；拒绝修改已有 ID。
3. **graph**：
   - `validate`：结构校验、连线两端存在、`uses` 引用的接口存在、关系类型与节点种类匹配、数据节点属主存在、里程碑引用存在、`rules` 违规检测（`forbid` / `only`，选择器支持节点 ID 和 `axis:value`）。
   - `slice(nodeId)`：按 ADR 与 GLOSSARY 产出上下文切片：原则与规则置顶、全局位置、本节点职责与领地（paths / public）、直接相邻节点的接口与契约等级、未关闭批注、验收条款。同时提供结构化结果和面向 LLM 的 Markdown 渲染。
   - `impact(nodeId | nodeId#interfaceId)`：直接使用方（依赖方、访问方、实现方）列为"将变为 stale"，更远的列为"可能受影响"。
   - `propagateStale(changedContracts)`：按 ADR-0005 返回应变为 stale 的节点。
4. **reconcile**：在 core 中定义 `RealityGraph` 类型（模块级依赖、穿透记录、未归属文件），实现与意图图的对账，按[对账差异表](../design/reconciliation.md)（源自第三轮 Q9）与成熟度规则输出差异列表。P1 只用测试夹具提供现实图，探针在后续阶段实现。

### packages/cli（新增）

- **先在 `.cartex/` 中新增 `cli` 节点及其依赖**（layer: interface，依赖 core），通过 `cartex validate` 后再写代码。
- 命令：`cartex validate [dir]`、`cartex slice <id> [--json]`、`cartex impact <id>[#interface]`、`cartex render [--out file]`（mermaid 渲染，保留 P0 的样式与图例约定，文字颜色必须在深色主题下可读）。
- 根目录 `pnpm graph` 改为调用 `cartex render`，删除 `scripts/render-mermaid.mjs`。

## 完成标准（全部满足才算完成）

1. `pnpm -r typecheck` 与 `pnpm -r test` 全部通过（测试框架用 vitest）。
2. `cartex validate .cartex` 在本仓库上退出码为 0。
3. `packages/core/test/fixtures/` 下每类错误至少有一个无效夹具：悬空连线、不存在的接口、错误的关系方向、`forbid` 违规、`only` 违规、数据节点无属主、里程碑引用不存在、试图修改 ID。每个夹具都让 `validate` 返回非零，并给出可读的具体信息。
4. `cartex slice canvas` 的输出包含：原则、规则、canvas 的 paths、mcp 与 core 的接口、指向 canvas 的 informs 来源。
5. `cartex impact core` 把 probes、infer、eval、mcp、canvas 和 cli 列为将变为 stale。
6. reconcile 对 [Q9 表](../design/reconciliation.md)中的每一行至少有一个测试（draft 与 locked 两种使用方都要覆盖）。
7. 包之间没有引用对方内部文件；core 不依赖任何其他 `@cartex/*` 包。
8. 新出现的术语已写入 `GLOSSARY.md`；难以逆转的决定已写成 ADR。
9. 以一个或多个 commit 提交，commit message 说明做了什么。

## 不在范围内

画布、MCP Server、探针、反向生成、Hooks。不要修改任何节点的成熟度（锁定只能由人执行）。
