// 创建并配置 Cartex MCP Server 实例（注册 ui:// 资源、8 个 AI 工具与 7 个仅画布工具）。
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { RootsListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { CANVAS_MIME_TYPE, CANVAS_RESOURCE_URI, loadCanvasHtml } from "./resource.ts";
import { CartexRuntime, resolveCartexDir, selectCartexDirFromRoots } from "./state.ts";
import { registerAppTools } from "./tools-app.ts";
import { registerModelTools } from "./tools-model.ts";
import type { CartexServerOptions } from "./types.ts";

export interface CartexMcpInstance {
  server: McpServer;
  runtime: CartexRuntime;
}

export const MODEL_TOOL_NAMES = [
  "cartex_overview",
  "cartex_slice",
  "cartex_impact",
  "cartex_propose",
  "cartex_note",
  "cartex_verify",
  "cartex_canvas",
  "cartex_infer",
] as const;

export const APP_TOOL_NAMES = [
  "cartex_app_get_state",
  "cartex_app_review_proposal",
  "cartex_app_set_maturity",
  "cartex_app_confirm_criterion",
  "cartex_app_update_note",
  "cartex_app_save_layout",
  "cartex_app_mark_reviewed",
  "cartex_app_list_history",
  "cartex_app_get_snapshot",
  "cartex_app_refresh_reality",
  "cartex_app_verify",
] as const;

export function createCartexMcpServer(options: CartexServerOptions): CartexMcpInstance {
  const cartexDir = resolveCartexDir(options.cartexDir);
  const runtime = new CartexRuntime(cartexDir, options.repoRoot, options.canvasHtmlPath, options.activeWorkspaceFile);
  const server = new McpServer({ name: "cartex", version: "0.0.1" });

  server.registerResource(
    "Cartex Canvas",
    CANVAS_RESOURCE_URI,
    { mimeType: CANVAS_MIME_TYPE, _meta: { ui: { prefersBorder: false } } },
    async (uri) => {
      const { html } = loadCanvasHtml(runtime);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: CANVAS_MIME_TYPE,
            text: html,
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      };
    },
  );

  registerModelTools(server, runtime);
  registerAppTools(server, runtime);

  if (options.allowDynamicRoots) {
    let syncSeq = 0;
    const syncFromClientRoots = (): Promise<void> => {
      const seq = ++syncSeq;
      const task = (async () => {
        if (!server.server.getClientCapabilities()?.roots) return;
        try {
          const { roots } = await server.server.listRoots(undefined, { timeout: 5000 });
          if (seq !== syncSeq) return;
          const selected = selectCartexDirFromRoots(roots);
          if (selected) {
            runtime.markRootsActive();
            runtime.retarget(selected.cartexDir, selected.repoRoot);
          }
        } catch {
          // 客户端未实现 roots/list 或请求超时时静默保留当前目标，不中断服务
        }
      })();
      runtime.trackSync(task);
      return task;
    };

    const prevOnInitialized = server.server.oninitialized;
    server.server.oninitialized = () => {
      prevOnInitialized?.();
      void syncFromClientRoots();
    };

    server.server.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
      await syncFromClientRoots();
    });
  }

  return { server, runtime };
}
