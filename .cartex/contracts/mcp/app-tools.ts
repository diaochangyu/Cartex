// mcp#app-tools（L2 契约）：仅画布可调用的 16 个治理、轮询、时间轴历史图集与契约 Diff 只读查询、多 Worktree 并发叠加与冲突雷达、现实图按需刷新、原地探针验真与版本自检/一键升级工具（_meta.ui.visibility: ["app"]），以及本地读写双 Token HTTP/SSE Web 画布服务。
import type { McpAppToolProtocol } from "../../../packages/core/src/index.ts";
import type {
  APP_ONLY_META,
  APP_TOOL_NAMES,
  CARTEX_GITHUB_REPO,
  CARTEX_VERSION,
  WebCanvasServerHandle,
  WebCanvasServerOptions,
  checkForUpdates,
  computeProjectWorktreeOverlay,
  detectInstallEnvironment,
  executeAppTool,
  performSafeUpgrade,
  startWebCanvasServer,
} from "../../../packages/mcp/src/index.ts";

export type { McpAppToolProtocol, WebCanvasServerHandle, WebCanvasServerOptions };

export interface McpAppToolsContract {
  readonly APP_TOOL_NAMES: typeof APP_TOOL_NAMES;
  readonly APP_ONLY_META: typeof APP_ONLY_META;
  readonly CARTEX_VERSION: typeof CARTEX_VERSION;
  readonly CARTEX_GITHUB_REPO: typeof CARTEX_GITHUB_REPO;
  readonly protocol?: McpAppToolProtocol;
  executeAppTool: typeof executeAppTool;
  startWebCanvasServer: typeof startWebCanvasServer;
  computeProjectWorktreeOverlay: typeof computeProjectWorktreeOverlay;
  detectInstallEnvironment: typeof detectInstallEnvironment;
  checkForUpdates: typeof checkForUpdates;
  performSafeUpgrade: typeof performSafeUpgrade;
}
