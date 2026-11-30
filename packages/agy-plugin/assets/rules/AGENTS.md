# Cartex 架构治理常驻规则

- **禁止直接编辑 `.cartex/`（含 `.cartex/.runtime/`）**：尚无 `.cartex/` 的仓库请通过 `cartex_infer`（`prepare` → `apply`）冷启动建图；已有意图图的变更一律通过 `cartex_propose` 提交提议，讨论与标注必须通过 `cartex_note`。
- **先看切片再改代码**：修改任何模块前，先调用 `cartex_slice` 获取该模块的上下文切片（原则、规则、领地、公开入口、直接相邻接口与验收条款）；涉及对外契约变更前，先调用 `cartex_impact` 评估影响范围。
- **尊重锁定边界与待审提议**：对 `locked` / `verified` / `stale` 模块的边界或契约提议须先由人在 Cartex 画布审批，审批前不得提前写入受影响源码。
- **变更后探针验真**：完成代码或测试修改后，调用 `cartex_verify` 运行探针与验收测试；不得自行宣称模块已验证（`verified` 只能由探针设置）。
