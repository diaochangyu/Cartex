// mcp#app-tools（L2 契约）：仅画布可调用的治理与增量轮询工具（_meta.ui.visibility: ["app"]）。
import type {
  APP_ONLY_META,
  APP_TOOL_NAMES,
  CartexRuntime,
  ReviewProposalResult,
  SetMaturityResult,
} from "../../../packages/mcp/src/index.ts";

export type { ReviewProposalResult, SetMaturityResult };

export interface McpAppToolsContract {
  readonly APP_TOOL_NAMES: typeof APP_TOOL_NAMES;
  readonly APP_ONLY_META: typeof APP_ONLY_META;
  CartexRuntime: new (cartexDir: string, repoRoot?: string, canvasHtmlPath?: string) => CartexRuntime;
}
