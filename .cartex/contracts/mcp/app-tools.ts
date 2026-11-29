// mcp#app-tools（L2 契约）：仅画布可调用的 7 个治理与轮询工具的完整协议 I/O（_meta.ui.visibility: ["app"]）。
import type { McpAppToolProtocol } from "../../../packages/core/src/index.ts";
import type { APP_ONLY_META, APP_TOOL_NAMES } from "../../../packages/mcp/src/index.ts";

export type { McpAppToolProtocol };

export interface McpAppToolsContract {
  readonly APP_TOOL_NAMES: typeof APP_TOOL_NAMES;
  readonly APP_ONLY_META: typeof APP_ONLY_META;
  readonly protocol?: McpAppToolProtocol;
}
