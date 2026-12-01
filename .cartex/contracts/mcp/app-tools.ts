// mcp#app-tools（L2 契约）：仅画布可调用的 13 个治理、轮询、时间轴历史图集与契约 Diff 只读查询、现实图按需刷新与原地探针验真工具（_meta.ui.visibility: ["app"]），以及本地读写双 Token HTTP/SSE Web 画布服务。
import type { McpAppToolProtocol } from "../../../packages/core/src/index.ts";
import type {
  APP_ONLY_META,
  APP_TOOL_NAMES,
  WebCanvasServerHandle,
  WebCanvasServerOptions,
  executeAppTool,
  startWebCanvasServer,
} from "../../../packages/mcp/src/index.ts";

export type { McpAppToolProtocol, WebCanvasServerHandle, WebCanvasServerOptions };

export interface McpAppToolsContract {
  readonly APP_TOOL_NAMES: typeof APP_TOOL_NAMES;
  readonly APP_ONLY_META: typeof APP_ONLY_META;
  readonly protocol?: McpAppToolProtocol;
  executeAppTool: typeof executeAppTool;
  startWebCanvasServer: typeof startWebCanvasServer;
}
