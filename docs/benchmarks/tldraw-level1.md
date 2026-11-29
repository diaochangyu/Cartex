# 第 1 级基准报告：`tldraw/tldraw`

- **目标仓库**：`https://github.com/tldraw/tldraw`（浅克隆 commit `98c344ce90e47001c5a1752cdec681362fc88b54`，53 个 workspace 单元，3,000+ 源码文件）
- **生成子代理**：`agy-subagent:generator`（通过 `cartex infer --emit-task` / `--apply` 任务包协议，耗时约 3.2 秒提取确定性骨架）
- **独立文档盲评子代理**：`agy-subagent:independent-l2-judge`（只读沙箱，零生成会话上下文）
- **盲测提交预测子代理**：`agy-subagent:blind-l3-predictor`（只读沙箱，物理隔离真实 Git diff 与仓库目录）

## 1. 生成规模

| 指标 | 数值 |
|---|---|
| 候选源码单元 | 53 → 聚合精化为 **34 个模块**（零重叠） |
| 外部能力节点 | **6 个**（`react-runtime`、`cloudflare-workers`、`tiptap-richtext`、`radix-ui`、`postgres-zero`、`ai-mcp-sdk`） |
| 确定性推导依赖边 | **166 条**（0 虚构边） |
| 分层规则 | 4 层（`foundation` / `state-data` / `editor-sdk` / `apps`），3 条 `forbid` 规则全部满足（0 降级） |
| 关联文档与标题锚点 | **43 条**（0 失真剔除） |

## 2. 三层评测结果

### L1 结构正确性：✅ 通过

| 指标 | 结果 |
|---|---|
| `cartex validate` | 0 错误，0 警告 |
| 源码认领覆盖率 | **99.1%**（0 认领冲突，0 空领地模块） |
| 可观测依赖精确率 / 召回率 | **100.0% / 100.0%**（0 未声明，0 未落地） |
| 文档链接与标题锚点有效率 | **100.0%**（43/43） |

### L2 与官方文档对齐（独立盲评）：综合得分 **72.5%**

| 维度 | 得分 |
|---|---|
| 评判独立性校验 | ✅ 通过（`agy-subagent:independent-l2-judge` ≠ `agy-subagent:generator`） |
| 官方文档概念召回率 | **73.3%**（11/15） |
| 34 个模块职责平均准确度 | **82.1%** |
| 分层与架构约束表达度 | **62.0%** |

**独立盲评暴露的关键真实问题（供后续迭代 `probes` / `infer` 参考）**：
1. **测试期依赖污染运行期边**：模块 `paths` 同时认领了包内测试文件与 `vitest.config.ts`，导致 `internal-config` 被二十余个模块依赖，且测试文件里的集成引用使服务端引擎 `sync-core` 出现指向前端 `tldraw` 的边、`tldraw` 出现指向测试驱动包 `driver` 的边。后续值得区分运行期源码引用与测试期引用。
2. **包级文档中的隔离禁令尚未自动提取为 `only` / `forbid` 规则**：例如 `@tldraw/libraries` README 明文规定"禁止任何已发布包依赖该私有包"，生成子代理未将其提炼为 `only` 规则。
3. **`editor-sdk` 层偏扁平**：`@tldraw/editor`（底层无头画布）与 `tldraw`（上层默认图形与 UI）位于同一层，可再细分一层。

### L3 Git 历史变更回放

- **公开入口变更影响范围命中率**（63 个有效代码提交中 18 个跨模块公开入口变更提交）：
  - 直接一跳（`direct`）命中率：**43.7%**
  - 含传递影响（`direct` + `mayBeAffected`）命中率：**49.3%**（其余多为同一 PR 同步更新 `examples` 或 `docs-site` 等并列消费者）
- **提交说明盲测模块预测**（最近 12 个真实 PR，预测器看不到任何文件路径与 diff）：
  - Precision：**87.8%**
  - Recall：**97.2%**
  - **Mean F1：88.6%**（12 个真实 PR 中有 9 个达到 F1 = 1.00）
