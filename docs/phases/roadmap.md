# Cartex 后续阶段路线图（P8 之后）

本文档记录 P8（外部仓库冷启动与任意深度纯容器嵌套）完成后的阶段演进优先级与设计边界，供后续规划与评审对齐。

---

## 阶段排序

1. **✅ P9 — 架构时间轴（Time Machine MVP）+ 防工作区只读脏盘**（已完成）
   - 基于 Git 历史对 `.cartex/` 意图图进行只读回放与相邻提交的结构化图级对比（不重跑 `scan`/`verify_cmd`，历史 Schema 单帧容错，完整复用 Cartex 自身 24+ 次 `.cartex/` 演进历史验证）；
   - 将个人画布视口/临时折叠态下沉至 `.cartex/.runtime/ui-state.json`（仅显式“保存共享布局”时写 `.cartex/layout.json`）；
   - 消除 `buildCanvasState()` 只读轮询时的隐式写盘副作用（`shouldBeStale` 仅在内存中投影，仅在显式写操作时落盘）。

2. **✅ P10 — 多语言 `LanguageProbe` SPI（TS/JS + Python + Go + Rust + 跨语言契约）**（已完成）
   - 在 `@cartex/probes` 抽象 `LanguageProbe` SPI，保留现有 `oxc-parser` 作为 TS/JS 一等公民；
   - **Tier 1**：基于 Tree-sitter WASM（零原生二进制分发包袱）+ 确定性生态 Resolver 补齐 **Python**（`pyproject.toml`/`__init__.py`/相对导入）、**Go**（`go.mod`/`go.work`/包级依赖）、**Rust**（`Cargo.toml`/`mod` 树/`crate::`）；
   - **Tier 2 / Tier 3**：预留通用 Tree-sitter + 声明式路径映射扩展口，以及 `index.scip` / 外部探针接入协议（面向 Java/C++/Bazel 等重编译语言）；
   - 补齐多语言混编仓的「跨语言契约指纹（OpenAPI / Protobuf / Prisma Schema）」实战验证与 `cartex_overview(parent)` 大仓渐进披露。

3. **✅ P11 & P11.1 — 多终端支持、`HostAdapter` SPI、单包分发与 `v0.1.0` 发布准备**（已完成）
   - **跨宿主安全隔离**：按客户端 UI 能力门控 `cartex_app_*` 注册（不支持 MCP Apps 时绝不向 stdio 暴露人权写工具）；
   - **非 AGY 终端画布降级**：`WebHostBridge` + 按需本地 `127.0.0.1:0` HTTP/SSE 画布服务（读写双 Token 隔离，`cartex serve` / `cartex_canvas` 自动拉起浏览器）；
   - **多终端适配（`@cartex/hosts`）**：基于 `HostAdapter` SPI 与 Canonical Hook IR 统一支持 Antigravity、Claude Code、Orca、Cursor、Codex、VS Code、ChatGPT Desktop；
   - **发布与分发**：补齐 `LICENSE`、中英双语 `README`、`.github/workflows/ci.yml`、单包 `cartex-0.1.0.tgz` 与双原生插件 Release 归档及 `INSTALL.md` 自动安装协议。

4. **✅ P12 — Time Machine v2（统一时空舞台、全顶部面板、A⇄B / WORKING / 契约 Diff 与 `cartex_history`）**（已完成）
   - **Canonical Super-Graph**：基于历史并集缓存 ELK 布局并 $O(V+E)$ 投影，拖拽时间轴零跳动；
   - **全顶部统一时光机面板**：入口、控制、热力时间轨与退出全部收拢在顶部 `.cx-tm-studio`，与底部 Inspector 零冲突；
   - **深度演进能力**：A⇄B 跨版本与 `WORKING` 未提交对比、Ghost 移除节点快照、懒加载行级契约 Unified Diff、单模块考古、Markdown 变更日志复制与 AI 只读工具 `cartex_history`。

---

## P9 架构时间轴（Time Machine）设计备忘

### 定位与价值边界
- **核心能力**：基于 Git 历史对 `.cartex/` 意图图进行**只读回放**与**相邻提交/里程碑之间的结构化变更对比**（新增/删除节点、依赖增删、成熟度跃迁、契约指纹与规则变更）。
- **明确边界**：
  - 只回放 `.cartex/` 意图图快照，**不重跑**历史 commit 上的 `cartex scan` 或 `verify_cmd`（避免构建环境漂移、依赖不可复现与耗时失控）；
  - 只读预览态：在历史时间点上禁用所有写操作（提议审阅、成熟度切换、批注写入、布局落盘），仅允许切换回 `HEAD` 后恢复编辑；
  - 仅在 `.cartex/` 变更提交序列上步进（`git log -- .cartex/`），跳过无关的纯代码提交；
  - 历史帧 Schema 宽松容错（早期 YAML 缺省字段自动补齐或单帧标灰跳过，绝不崩掉整条时间轴）；历史已删除节点不在当前 `layout.json` 时自动走 ELK 补位。

### 最小可行方案（MVP）设计要点
1. **数据层（`@cartex/mcp` 新增只读查询）**：
   - `git log --format=... -- .cartex/` 拉取最近的意图图变更 commit 列表（含 hash、时间、提交说明）；
   - 复用 `git ls-tree` + `git show <rev>:.cartex/...` 在内存中解析指定 commit 的只读 `IntentGraph` 快照（不污染工作区文件）；
   - 纯函数 `diffIntentGraphs(prev, next)` 计算相邻两个快照之间的图级 diff（节点增删/成熟度变化、边增删、契约指纹变化）。
2. **画布层（`@cartex/canvas` 只读回放条）**：
   - 底部或顶部提供轻量时间轴滑块与 commit 列表，顶部显示显眼的「历史只读预览（`<short-sha>`）· 返回最新」横幅；
   - 对比视图复用现有高亮色语义（新增=绿、删除=红虚线、修改=琥珀），点击节点可在 Inspector 查看该时间点的只读契约与条款快照。
3. **非目标**：
   - 不做基于历史 commit 的交互式 rebase/revert；
   - 不在无 Git 仓库或浅克隆（shallow clone 仅 1 commit）时强行启用，优雅降级提示即可。
