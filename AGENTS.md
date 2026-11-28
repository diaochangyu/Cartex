# Cartex 开发规则

- 术语以 `GLOSSARY.md` 为准；新增或改变术语时同步更新它。难以逆转的决定写进 `docs/adr/`。
- Cartex 自身的架构图在 `.cartex/`。改动包之间的依赖或对外接口前，先更新 `.cartex/` 中对应的节点或依赖，再改代码。
- 包之间只能引用对方 `src/index.ts` 导出的内容，不得引用其他包的内部文件。
- 依赖方向必须符合 `.cartex/system.yaml` 中的 `rules`。
- `spikes/` 下的代码只用于回答探索问题，正式包不得引用它。
- 跨包共享的数据结构只定义在 `packages/core` 中。
