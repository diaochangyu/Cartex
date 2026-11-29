// 创建并配置 Cartex MCP Server 实例（注册 ui:// 资源、7 个 AI 工具与 7 个仅画布工具）。
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CANVAS_MIME_TYPE, CANVAS_RESOURCE_URI, loadCanvasHtml } from "./resource.ts";
import { CartexRuntime, resolveCartexDir } from "./state.ts";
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
] as const;

export const APP_TOOL_NAMES = [
  "cartex_app_get_state",
  "cartex_app_review_proposal",
  "cartex_app_set_maturity",
  "cartex_app_confirm_criterion",
  "cartex_app_update_note",
  "cartex_app_save_layout",
  "cartex_app_mark_reviewed",
] as const;

export function createCartexMcpServer(options: CartexServerOptions): CartexMcpInstance {
  const cartexDir = resolveCartexDir(options.cartexDir);
  const runtime = new CartexRuntime(cartexDir, options.repoRoot, options.canvasHtmlPath);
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

  return { server, runtime };
}
