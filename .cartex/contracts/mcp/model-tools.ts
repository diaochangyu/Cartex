// mcp#model-tools（L2 契约）：AI 可调用的 7 个 MCP 工具与 ui:// 画布资源挂载。
import type {
  CartexMcpInstance,
  CartexServerOptions,
  MODEL_TOOL_NAMES,
  ProposeResult,
  VerifyRunResult,
} from "../../../packages/mcp/src/index.ts";
import type { CartexRuntime } from "../../../packages/mcp/src/index.ts";

export type { CartexMcpInstance, CartexServerOptions, ProposeResult, VerifyRunResult };

export interface McpModelToolsContract {
  readonly MODEL_TOOL_NAMES: typeof MODEL_TOOL_NAMES;
  readonly CANVAS_RESOURCE_URI: "ui://cartex/canvas.html";
  createCartexMcpServer(options: CartexServerOptions): CartexMcpInstance;
  loadCanvasHtml(runtime: CartexRuntime): { html: string; source: string };
}
