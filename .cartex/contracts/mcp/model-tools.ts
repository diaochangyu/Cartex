// mcp#model-tools（L2 契约）：AI 可调用的 9 个 MCP 工具（含 cartex_history 只读架构考古工具）的完整协议 I/O、ui:// 画布资源挂载、跨宿主能力门控与 Streamable HTTP 多会话服务。
import type { McpModelToolProtocol } from "../../../packages/core/src/index.ts";
import type {
  CartexMcpInstance,
  CartexServerOptions,
  HttpMcpServerHandle,
  HttpMcpServerOptions,
  MODEL_TOOL_NAMES,
  startHttpMcpServer,
} from "../../../packages/mcp/src/index.ts";

export type { CartexMcpInstance, CartexServerOptions, HttpMcpServerHandle, HttpMcpServerOptions, McpModelToolProtocol };

export interface McpModelToolsContract {
  readonly MODEL_TOOL_NAMES: typeof MODEL_TOOL_NAMES;
  readonly CANVAS_RESOURCE_URI: "ui://cartex/canvas.html";
  readonly protocol?: McpModelToolProtocol;
  createCartexMcpServer(options: CartexServerOptions): CartexMcpInstance;
  startHttpMcpServer: typeof startHttpMcpServer;
}
