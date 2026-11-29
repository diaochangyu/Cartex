# Cartex

人与 AI Agent 共用的架构地图：维护项目的意图图，与代码推导出的现实图对账，并把地图作为上下文提供给 Agent。

- 术语：[GLOSSARY.md](GLOSSARY.md)
- 决策：[docs/adr/](docs/adr/)；对账差异表：[docs/design/reconciliation.md](docs/design/reconciliation.md)
- Cartex 自身的架构图：[.cartex/](.cartex/)（`pnpm graph` 即 `cartex render`，生成 mermaid 视图）

## 命令行

```sh
pnpm install
pnpm exec cartex validate .cartex      # 校验意图图，有错误时退出码非零
pnpm exec cartex slice canvas          # 节点的上下文切片（--json 输出结构化结果）
pnpm exec cartex impact core#schema    # 修改节点或接口的影响范围
pnpm exec cartex align --missing       # 为依赖建立契约指纹基线（ADR-0013）
pnpm exec cartex scan                  # 扫描代码得到现实图，与意图图对账
pnpm exec cartex verify core           # 运行 verify_cmd，输出验收覆盖矩阵
pnpm exec cartex validate --base HEAD  # 与 Git 基线对比，发现节点文件被改名
pnpm exec cartex infer <repo>          # 反向生成 .cartex/ 草稿（支持 --emit-task / --apply 与宿主 Agent 协作）
pnpm exec cartex eval <repo>           # 运行三层自动评测（支持 --emit-tasks / --score 独立子代理盲评）
pnpm graph                             # cartex render，输出 mermaid 视图
pnpm typecheck && pnpm test            # 即 pnpm -r typecheck / pnpm -r test
```

需要 Node ≥ 22.18：包以 TypeScript 源码直接运行（ADR-0011）。

## 仓库结构

| 路径 | 内容 |
|---|---|
| `packages/core` | 数据结构、意图图读写、图计算、对账 |
| `packages/probes` | 现实探针：依赖扫描、验收测试结果 |
| `packages/infer` | 从已有代码反向生成意图图 |
| `packages/eval` | 反向生成的自动评测 |
| `packages/mcp` | MCP Server |
| `packages/canvas` | 画布（MCP App / Web） |
| `packages/cli` | `cartex` 命令行：validate / slice / impact / render |
| `packages/agy-plugin` | Antigravity 插件：MCP 配置、Hooks、Skill |
| `spikes/` | 探索代码，结论产出后归档 |
