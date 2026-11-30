# ADR-0019：跨宿主治理隔离、读写双 Token Web 画布与 Streamable HTTP 安全边界

- 状态：已采纳（2026-12-01）
- 关联：ADR-0003（人机权限隔离）、ADR-0007（分区域提议）、ADR-0009（仅画布工具与独立 Web 认证隔离）

## 背景

在支持 Antigravity 之外的多终端（Claude Code、Orca、Cursor、Codex、VS Code、ChatGPT 桌面版）时，暴露出三类跨宿主安全与运行边界问题：

1. **MCP Apps 隐藏元数据失效**：不支持 MCP Apps 规范的宿主会忽略 `_meta.ui.visibility: ["app"]`，将 11 个 `cartex_app_*` 人权治理工具直接暴露给 LLM；
2. **本地 Web 画布权限回环风险**：若非 MCP-App 宿主调用 `cartex_canvas` 时把写权限 Token 返回给 LLM，模型即可通过 `curl` 直接调用本地 HTTP 写接口自批 `locked` 提议；
3. **ChatGPT 桌面版远程隧道暴露面**：ChatGPT 桌面版需通过 Streamable HTTP 端点接入，若未强制鉴权或将 Web 画布挂载在同一隧道端口，会把写接口暴露到公网；
4. **多 Worktree 并发串台**：Orca 等多工作树宿主并行启动多个 stdio MCP 进程时，共读全局 `~/.cache/cartex/active-workspace.json` 会造成跨工作区静默劫持。

## 决策

1. **`appToolsMode` 默认 Fail-Closed（`auto`）**：
   - 仅当客户端在 MCP `initialize` 握手中声明 MCP Apps UI 扩展能力（`io.modelcontextprotocol/ui`）或显式传入 `--app-tools=enabled`（Antigravity 原生插件）时才启用 `cartex_app_*`；
   - `--app-tools=disabled`（及全部 Streamable HTTP 会话）彻底不注册 `cartex_app_*`、`ui://cartex/canvas.html` 与 `_meta.ui`。
2. **本地 Web 画布读写双 Token 隔离**：
   - `startWebCanvasServer` 生成独立的 256-bit `readToken`（仅允许 `get_state` / `list_history` / `get_snapshot` / `refresh_reality`）与 `writeToken`（允许全部 11 项）；
   - `cartex_canvas` 响应给 LLM 的 URL **绝不包含 `writeToken`**，仅返回只读 `readUrl`；人权治理链接仅由用户在本地终端运行 `cartex serve` 获取；
   - `GET /?token=` 写入按端口隔离的 `Set-Cookie: cartex_sid_<port>=...; HttpOnly; SameSite=Strict; Path=/` 支撑 F5 刷新与 Orca 多 worktree 并发；`POST /api/app/:toolName` 强制校验精确 `Host`、必填精确 `Origin` 与 `X-Cartex-Token`。
3. **Streamable HTTP 多会话池与物理隔离**：
   - `startHttpMcpServer` 监听 `127.0.0.1`，单进程共享 `CartexRuntime` + Stateful 多会话池（上限 32 会话 + 30min 空闲回收）；
   - 默认自动生成 256-bit Bearer Token（`sha256` + `timingSafeEqual` 校验），强制禁用 `appToolsMode` 与 `webCanvasFallback`，画布始终仅运行在独立本地端口。
4. **多 Worktree 隔离**：
   - 仅当显式传入 `--data-dir` / `CARTEX_DATA_DIR` / `PLUGIN_DATA`（AGY 全局插件模式）时才监听 `active-workspace.json`；
   - `.cartex/system.yaml` 新增 `interface-below-host` 规则，由探针自动守护 `cli`/`mcp`/`canvas` 不反向依赖 `agy-plugin`。
