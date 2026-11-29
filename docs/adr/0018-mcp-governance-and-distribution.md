# MCP 提议运行时存储、画布信任锚点与原生依赖分发边界

P4 实现 `packages/mcp` 及双模型安全审计后，确立四项难以逆转的边界决定：

1. **提议持久化在 `.cartex/.runtime/proposals/`（不入 Git）**：提议是 AI 与人在单次协作周期中的待审队列与 `draft` 撤回快照，属于运行时治理状态而非最终架构真值，因此与 `reality.json`、`verify/` 同置于 `.runtime/` 下；落盘到 `.cartex/` 的正式 YAML 才入 Git。
2. **画布 HTML 必须从 Cartex 自身安装目录加载，绝不从被分析仓库读取**：MCP App 画布拥有调用全部 `visibility: ["app"]` 人权工具的权限，是治理权限的信任锚点。若从目标仓库路径读取 `canvas.html`，不可信仓库可注入恶意页面冒充人执行锁定、批准或废弃操作。因此 `loadCanvasHtml` 只接受显式环境变量 `CARTEX_CANVAS_HTML`、显式构造参数，或基于 `import.meta.url` 相对 Cartex 自身包目录解析的产物，否则回退内置占位页。
3. **涉及执行或全局影响的字段归入 `locked` 区（先审后生效）**：除 `locked` 及以上节点、契约与全局规则外，AI 修改或设置 `verify_cmd`（会在 `cartex_verify` 中经 shell 执行）、创建 `data` / `external` 节点或带 `L2`/`L3` 契约文件的模块、修改/删除已 `concluded` 的探索节点、以及删除含接口的节点，均须先审后生效；AI 提议的验收条款一律强制 `confirmed: false`，不得自确认。
4. **分发边界的 `oxc-parser` 原生模块处理**：`packages/mcp` 通过 esbuild 打成单文件 `dist/server.mjs`（ADR-0011），因 `oxc-parser` 含平台相关 `.node` 原生绑定无法内联，打包时设为 `--external:oxc-parser`，在 `packages/mcp/package.json` 中显式声明运行时依赖；P6 打包全局插件时需随包携带对应平台绑定或通过包管理器安装解析。
