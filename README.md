# Cartex

人与 AI Agent 共用的架构地图：维护项目的意图图，与代码推导出的现实图对账，并把地图作为上下文提供给 Agent。

- 术语：[GLOSSARY.md](GLOSSARY.md)
- 决策：[docs/adr/](docs/adr/)
- Cartex 自身的架构图：[.cartex/](.cartex/)（`pnpm graph` 生成 mermaid 视图）

## 仓库结构

| 路径 | 内容 |
|---|---|
| `packages/core` | 数据结构、意图图读写、图计算、对账 |
| `packages/probes` | 现实探针：依赖扫描、验收测试结果 |
| `packages/infer` | 从已有代码反向生成意图图 |
| `packages/eval` | 反向生成的自动评测 |
| `packages/mcp` | MCP Server |
| `packages/canvas` | 画布（MCP App / Web） |
| `packages/agy-plugin` | Antigravity 插件：MCP 配置、Hooks、Skill |
| `spikes/` | 探索代码，结论产出后归档 |
