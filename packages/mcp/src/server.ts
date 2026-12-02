// 创建并配置 Cartex MCP Server 实例（注册 ui:// 资源、8 个 AI 工具与按宿主能力门控的 11 个仅画布工具）。
import { EXTENSION_ID, getUiCapability } from "@modelcontextprotocol/ext-apps/server";
import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { RootsListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { CARTEX_VERSION } from "@cartex/core";
import { CANVAS_MIME_TYPE, CANVAS_RESOURCE_URI, loadCanvasHtml } from "./resource.ts";
import { CartexRuntime, resolveCartexDir, selectCartexDirFromRoots } from "./state.ts";
import { registerAppTools } from "./tools-app.ts";
import { registerModelTools } from "./tools-model.ts";
import type { CartexServerOptions } from "./types.ts";
import { startWebCanvasServer, type WebCanvasServerHandle } from "./web-canvas.ts";

export interface CartexMcpInstance {
  server: McpServer;
  runtime: CartexRuntime;
  /** 当前会话是否启用了 cartex_app_* 人权工具。 */
  isAppToolsEnabled(): boolean;
  /** 释放连接与惰性启动的本地 Web 画布（若有）。 */
  close(): Promise<void>;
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
  "cartex_history",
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
  "cartex_app_get_history_atlas",
  "cartex_app_get_contract_diff",
  "cartex_app_get_worktree_overlay",
  "cartex_app_refresh_reality",
  "cartex_app_verify",
  "cartex_app_check_update",
  "cartex_app_upgrade",
] as const;

/** 检测客户端在 MCP initialize 握手中是否声明了 MCP Apps UI 扩展能力（ADR-0019）。 */
export function clientSupportsMcpAppsUi(capabilities: unknown): boolean {
  if (!capabilities || typeof capabilities !== "object") return false;
  const caps = capabilities as Record<string, unknown>;
  // 1. 标准扩展位：capabilities.extensions["io.modelcontextprotocol/ui"]
  const uiCap = getUiCapability(caps as Parameters<typeof getUiCapability>[0]);
  if (uiCap) {
    if (Array.isArray(uiCap.mimeTypes) && uiCap.mimeTypes.length > 0) {
      return uiCap.mimeTypes.includes(CANVAS_MIME_TYPE);
    }
    return true;
  }
  // 2. 兼容 experimental["io.modelcontextprotocol/ui"]
  const experimental = caps.experimental;
  if (experimental && typeof experimental === "object") {
    const expUi = (experimental as Record<string, unknown>)[EXTENSION_ID];
    if (expUi && typeof expUi === "object") {
      const mimeTypes = (expUi as Record<string, unknown>).mimeTypes;
      if (Array.isArray(mimeTypes) && mimeTypes.length > 0) {
        return mimeTypes.includes(CANVAS_MIME_TYPE);
      }
      return true;
    }
  }
  return false;
}

export function createCartexMcpServer(options: CartexServerOptions): CartexMcpInstance {
  const cartexDir = resolveCartexDir(options.cartexDir);
  const runtime =
    options.runtime instanceof CartexRuntime
      ? options.runtime
      : new CartexRuntime(cartexDir, options.repoRoot, options.canvasHtmlPath, options.activeWorkspaceFile);

  const appToolsMode = options.appToolsMode ?? "auto";
  const webCanvasFallback = options.webCanvasFallback ?? true;

  const server = new McpServer(
    { name: "cartex", version: CARTEX_VERSION },
    { debouncedNotificationMethods: ["notifications/tools/list_changed"] },
  );

  // appToolsMode === "disabled" 时不注册 ui:// 资源，防不支持画布的客户端挂载空白 iframe
  if (appToolsMode !== "disabled") {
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
  }

  let appToolsEnabled = appToolsMode === "enabled";
  let appToolHandles: RegisteredTool[] = [];

  if (appToolsMode !== "disabled") {
    appToolHandles = registerAppTools(server, runtime);
    if (appToolsMode === "auto") {
      // 默认 Fail-Closed：注册后立即禁用，仅在握手确认宿主具备 MCP Apps UI 能力时解锁
      for (const h of appToolHandles) h.disable();
    }
  }

  let webCanvasPromise: Promise<WebCanvasServerHandle> | null = null;
  let webCanvasHandle: WebCanvasServerHandle | null = null;
  const ensureWebCanvas = (): Promise<WebCanvasServerHandle> => {
    if (!webCanvasPromise) {
      webCanvasPromise = startWebCanvasServer(runtime).then((h) => {
        webCanvasHandle = h;
        return h;
      });
    }
    return webCanvasPromise;
  };

  registerModelTools(server, runtime, {
    attachUiMeta: appToolsMode !== "disabled",
    isAppToolsEnabled: () => appToolsEnabled,
    webCanvasFallback,
    ...(webCanvasFallback ? { ensureWebCanvas } : {}),
    ...(options.openBrowserOnCanvas !== undefined ? { openBrowserOnCanvas: options.openBrowserOnCanvas } : {}),
  });

  const closeWebCanvas = async () => {
    const handle = webCanvasHandle ?? (webCanvasPromise ? await webCanvasPromise.catch(() => null) : null);
    webCanvasHandle = null;
    webCanvasPromise = null;
    if (handle) await handle.close();
  };

  const prevOnClose = server.server.onclose;
  server.server.onclose = () => {
    prevOnClose?.();
    void closeWebCanvas();
  };

  // oninitialized 钩子：处理 auto 模式下的 MCP Apps UI 能力检测 + 动态工作区 roots 同步
  let syncSeq = 0;
  const syncFromClientRoots = (): Promise<void> => {
    const seq = ++syncSeq;
    const task = (async () => {
      if (!server.server.getClientCapabilities()?.roots) return;
      try {
        const { roots } = await server.server.listRoots(undefined, { timeout: 5000 });
        if (seq !== syncSeq) return;
        const rootPaths: string[] = [];
        for (const r of roots) {
          if (typeof r.uri === "string" && r.uri.startsWith("file://")) {
            try {
              const { fileURLToPath } = await import("node:url");
              rootPaths.push(fileURLToPath(r.uri));
            } catch {
              // ignore invalid file URI
            }
          }
        }
        runtime.setClientRootPaths(rootPaths);
        if (runtime.isWorkspacePinned()) return;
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

  if (options.allowDynamicRoots) {
    runtime.setRootsRefresher(() => syncFromClientRoots());
  }

  const prevOnInitialized = server.server.oninitialized;
  server.server.oninitialized = () => {
    prevOnInitialized?.();
    if (appToolsMode === "auto" && !appToolsEnabled) {
      const caps = server.server.getClientCapabilities();
      if (clientSupportsMcpAppsUi(caps)) {
        appToolsEnabled = true;
        for (const h of appToolHandles) h.enable();
      }
    }
    if (options.allowDynamicRoots) {
      void syncFromClientRoots();
    }
  };

  if (options.allowDynamicRoots) {
    server.server.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
      await syncFromClientRoots();
    });
  }

  return {
    server,
    runtime,
    isAppToolsEnabled: () => appToolsEnabled,
    async close() {
      await closeWebCanvas();
      await server.close();
    },
  };
}

/** 创建并立即连接标准 stdio 传输的 Cartex MCP Server（供 CLI `cartex mcp` 复用）。 */
export async function startStdioMcpServer(options: CartexServerOptions): Promise<CartexMcpInstance> {
  const instance = createCartexMcpServer(options);
  await instance.server.connect(new StdioServerTransport());
  return instance;
}
