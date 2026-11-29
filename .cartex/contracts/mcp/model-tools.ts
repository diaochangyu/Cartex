// mcp#model-tools（L2 契约）：AI 可调用的 7 个 MCP 工具的完整协议 I/O 与 ui:// 画布资源挂载。
import type { McpModelToolProtocol } from "../../../packages/core/src/index.ts";
import type { CartexMcpInstance, CartexServerOptions, MODEL_TOOL_NAMES } from "../../../packages/mcp/src/index.ts";

export type { CartexMcpInstance, CartexServerOptions, McpModelToolProtocol };

export interface McpModelToolsContract {
  readonly MODEL_TOOL_NAMES: typeof MODEL_TOOL_NAMES;
  readonly CANVAS_RESOURCE_URI: "ui://cartex/canvas.html";
  readonly protocol?: McpModelToolProtocol;
  createCartexMcpServer(options: CartexServerOptions): CartexMcpInstance;
}
