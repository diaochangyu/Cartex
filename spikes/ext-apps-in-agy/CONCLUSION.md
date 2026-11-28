# Spike 结论：ext-apps-in-agy

**问题**：当前 agy 中，侧边栏面板、上下文胶囊、仅画布可调用的工具三项是否都可用？
**结论**：可行，P3 按 MCP App 方案推进。（2026-11-29，用户手动验证 + `.data/log.jsonl`）

| 测试 | 结果 | 证据 |
|---|---|---|
| T1 面板连接宿主 | ✅ | 日志 `T1_connected` |
| T2 AI 调用 `spike_canvas(focus)` 驱动视图 | ✅ | `T2_tool_result_received {focus: probes}` |
| T3 仅画布可调用的工具 | ✅ | `T3_app_only_call` ×2 |
| T3' AI 看不到 `app_lock` | ✅ | 用户观察（日志无法记录） |
| T4 上下文胶囊 | ✅ | `T4_update_model_context`，用户确认胶囊出现、Agent 能复述 |
| T5a 发消息到本会话 | ✅ | `T5a_send_message` 后紧接着 `set_maturity` |
| T5b 派发到新会话 | ✅ | 返回 `conversationId` |
| T6 打开文件 | ✅ | `T6_toggle_aux_pane` |
| T7 轮询感知 AI 修改 | ✅ | AI 修改后约 1.5 秒画布检测到 |
| T8 全页视图 | ✅ | 用户观察（日志中没有单独的连接记录，见下） |

## 对设计有影响的发现

- 宿主能力：`openLinks`、`serverTools`、`updateModelContext {text, resourceLink}`、`message {text}`。`updateModelContext` 支持 `resourceLink`，批注可以附带指向 `.cartex/` 资源的链接，而不只是纯文本。
- 侧边栏中 `displayMode` 仍报告为 `inline`，**不能用它区分侧边栏和内联**；画布需要自适应容器尺寸。
- 日志里只有一次 `T1_connected`，说明重复打开时面板可能被复用而不是重新加载。正式画布要假设"连接一次、长期存活"，靠轮询保持新鲜。
- `app-with-deps` 打包后画布约 1 MiB，低于 10 MiB 上限，但正式版应改用不带依赖的入口以缩小体积。
- 小缺陷（不影响结论）：首次轮询会误报一次 `T7`（version 1 → 1）。
