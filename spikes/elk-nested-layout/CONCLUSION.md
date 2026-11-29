# Spike 结论：elk-nested-layout

**问题**：`elkjs` 能否把嵌套模块与汇总后的依赖画清楚，并在 200 个节点内保持可读？
**结论**：可行。采用无 Web Worker 的同步打包入口 `elkjs/lib/elk.bundled.js`（兼容 MCP App 沙箱 iframe CSP），在 200 节点多层嵌套图与折叠汇总边下全部零重叠、耗时 < 500ms，体积约 1.53 MiB（远低于 10 MiB 单文件上限）。（2026-11-29，`node spikes/elk-nested-layout/bench.mjs` 实测）

## 实测数据

- `elkjs/lib/elk.bundled.js` 原始体积：**1,570 KiB**（~1.53 MiB），esbuild 压缩后更小。

| 场景 | 边数 | 耗时 (ms) | 画布尺寸 (W×H) | 节点重叠 |
|---|---:|---:|---|---:|
| `cartex-self`（14 节点） | 27 | 73 | 1560 × 585 | 0 |
| `nested-50`（多层嵌套展开） | 90 | 157 | 10208 × 929 | 0 |
| `nested-200`（多层嵌套展开） | 360 | 482 | 40574 × 1389 | 0 |
| `nested-200`（半数折叠 + 汇总边） | 270 | 280 | 23410 × 1116 | 0 |

## 对正式画布（`packages/canvas`）的设计指导

1. **采用 `elkjs/lib/elk.bundled.js`**：零 Web Worker，避免沙箱 iframe CSP 禁止 `blob:` Worker 导致布局失效。
2. **折叠容器做边汇总**：半数折叠后边数下降 25%、布局耗时下降 42%（482ms → 280ms），大图默认可按需折叠深层容器并汇总跨容器依赖边。
3. **布局参数**：开启 `elk.hierarchyHandling: "INCLUDE_CHILDREN"` 与合理 `elk.aspectRatio`（如 `1.6`），同时优先尊重 `.cartex/layout.json` 中已保存的手动位置，仅对缺失坐标的节点或用户点击"自动布局"时运行 ELK。
