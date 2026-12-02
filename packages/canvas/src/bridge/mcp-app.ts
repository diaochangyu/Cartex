// Antigravity MCP App 宿主桥接实现（使用 @modelcontextprotocol/ext-apps 瘦身入口）。
import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import type {
  CanvasMode,
  CanvasState,
  LayoutData,
  LayoutSaveScope,
  NodeId,
  ProjectWorktreeOverlayResult,
} from "@cartex/core";

declare const __CARTEX_VERSION__: string | undefined;
const CANVAS_APP_VERSION = typeof __CARTEX_VERSION__ === "string" ? __CARTEX_VERSION__ : "0.1.5";
import type {
  AppCheckUpdateOutput,
  AppConfirmCriterionInput,
  AppConfirmCriterionOutput,
  AppGetContractDiffInput,
  AppGetContractDiffOutput,
  AppGetHistoryAtlasOutput,
  AppGetSnapshotOutput,
  AppGetStateOutput,
  AppListHistoryOutput,
  AppMarkReviewedInput,
  AppMarkReviewedOutput,
  AppRefreshRealityOutput,
  AppReviewProposalInput,
  AppReviewProposalOutput,
  AppSaveLayoutOutput,
  AppSetMaturityInput,
  AppSetMaturityOutput,
  AppUpdateNoteInput,
  AppUpdateNoteOutput,
  AppUpgradeOutput,
  AppVerifyOutput,
  HostBridge,
  HostCapabilities,
} from "./types.ts";

const AuxPaneResponseSchema = z.object({ isError: z.boolean().optional() }).passthrough();

export class McpAppHostBridge implements HostBridge {
  readonly mode = "mcp-app" as const;
  readonly kind = "mcp" as const;
  private readonly app: App;
  private readonly focusListeners = new Set<(focus: NodeId | null, mode?: CanvasMode) => void>();
  private readonly stateListeners = new Set<(state: CanvasState) => void>();
  private connected = false;

  constructor() {
    this.app = new App({ name: "Cartex Canvas", version: CANVAS_APP_VERSION }, {});
    this.app.ontoolinput = ({ arguments: args }) => {
      const a = args as { focus?: NodeId; mode?: CanvasMode } | undefined;
      if (a && ("focus" in a || "mode" in a)) {
        for (const cb of this.focusListeners) cb(a.focus ?? null, a.mode);
      }
    };
    this.app.ontoolresult = (result) => {
      const sc = result.structuredContent as { state?: CanvasState; focus?: NodeId | null; mode?: CanvasMode } | undefined;
      if (sc?.state) {
        for (const cb of this.stateListeners) cb(sc.state);
      }
      if (sc && ("focus" in sc || "mode" in sc)) {
        for (const cb of this.focusListeners) cb(sc.focus ?? null, sc.mode);
      }
    };
    this.app.onhostcontextchanged = (ctx) => {
      if (ctx.theme) applyDocumentTheme(ctx.theme);
      if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    };
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    await this.app.connect();
    this.connected = true;
    const ctx = this.app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  }

  getCapabilities(): HostCapabilities {
    if (!this.connected) return { message: true, updateModelContext: true };
    const caps = this.app.getHostCapabilities();
    return {
      message: Boolean(caps?.message),
      updateModelContext: Boolean(caps?.updateModelContext),
    };
  }

  private async callTool<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const formatPermErr = (raw: string): string =>
      /permission_denied/i.test(raw)
        ? `当前运行中的 Cartex MCP 进程版本较旧，尚未注册 ${name}；请重启 Antigravity（或关闭并重新启用 Cartex 插件）后再试。`
        : raw;
    try {
      const res = await this.app.callServerTool({ name, arguments: args });
      if (res.isError) {
        const text = (res.content as { text?: string }[] | undefined)?.[0]?.text ?? `${name} 调用失败`;
        throw new Error(formatPermErr(text));
      }
      return res.structuredContent as T;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new Error(formatPermErr(msg));
    }
  }

  getState(sinceVersion?: number): Promise<AppGetStateOutput> {
    return this.callTool<AppGetStateOutput>(
      "cartex_app_get_state",
      sinceVersion !== undefined ? { sinceVersion } : {},
    );
  }

  switchWorkspace(repoRoot: string): Promise<AppGetStateOutput> {
    return this.callTool<AppGetStateOutput>("cartex_app_get_state", { switchRepoRoot: repoRoot });
  }

  setWorkspacePinned(pinned: boolean): Promise<AppGetStateOutput> {
    return this.callTool<AppGetStateOutput>("cartex_app_get_state", { pinWorkspace: pinned });
  }

  refreshWorkspaces(): Promise<AppGetStateOutput> {
    return this.callTool<AppGetStateOutput>("cartex_app_get_state", { refreshWorkspaces: true });
  }

  reviewProposal(input: AppReviewProposalInput): Promise<AppReviewProposalOutput> {
    return this.callTool<AppReviewProposalOutput>("cartex_app_review_proposal", input as unknown as Record<string, unknown>);
  }

  setMaturity(input: AppSetMaturityInput): Promise<AppSetMaturityOutput> {
    return this.callTool<AppSetMaturityOutput>("cartex_app_set_maturity", input as unknown as Record<string, unknown>);
  }

  confirmCriterion(input: AppConfirmCriterionInput): Promise<AppConfirmCriterionOutput> {
    return this.callTool<AppConfirmCriterionOutput>("cartex_app_confirm_criterion", input as unknown as Record<string, unknown>);
  }

  updateNote(input: AppUpdateNoteInput): Promise<AppUpdateNoteOutput> {
    return this.callTool<AppUpdateNoteOutput>("cartex_app_update_note", input as unknown as Record<string, unknown>);
  }

  saveLayout(layout: LayoutData, scope?: LayoutSaveScope, resetPersonal?: boolean): Promise<AppSaveLayoutOutput> {
    return this.callTool<AppSaveLayoutOutput>("cartex_app_save_layout", {
      ...(resetPersonal ? { resetPersonal: true } : { layout }),
      ...(scope !== undefined ? { scope } : {}),
    });
  }

  markReviewed(input: AppMarkReviewedInput): Promise<AppMarkReviewedOutput> {
    return this.callTool<AppMarkReviewedOutput>("cartex_app_mark_reviewed", input as unknown as Record<string, unknown>);
  }

  listHistory(limit?: number, offset?: number): Promise<AppListHistoryOutput> {
    return this.callTool<AppListHistoryOutput>("cartex_app_list_history", {
      ...(limit !== undefined ? { limit } : {}),
      ...(offset !== undefined ? { offset } : {}),
    });
  }

  getHistorySnapshot(sha: string, prevSha?: string): Promise<AppGetSnapshotOutput> {
    return this.callTool<AppGetSnapshotOutput>("cartex_app_get_snapshot", {
      sha,
      ...(prevSha !== undefined ? { prevSha } : {}),
    });
  }

  getHistoryAtlas(limit?: number, offset?: number): Promise<AppGetHistoryAtlasOutput> {
    return this.callTool<AppGetHistoryAtlasOutput>("cartex_app_get_history_atlas", {
      ...(limit !== undefined ? { limit } : {}),
      ...(offset !== undefined ? { offset } : {}),
    });
  }

  getContractDiff(input: AppGetContractDiffInput): Promise<AppGetContractDiffOutput> {
    return this.callTool<AppGetContractDiffOutput>("cartex_app_get_contract_diff", input as unknown as Record<string, unknown>);
  }

  getWorktreeOverlay(force?: boolean): Promise<ProjectWorktreeOverlayResult> {
    return this.callTool<ProjectWorktreeOverlayResult>(
      "cartex_app_get_worktree_overlay",
      force ? { force: true } : {},
    );
  }

  refreshReality(): Promise<AppRefreshRealityOutput> {
    return this.callTool<AppRefreshRealityOutput>("cartex_app_refresh_reality", {});
  }

  verify(nodeId?: NodeId): Promise<AppVerifyOutput> {
    return this.callTool<AppVerifyOutput>("cartex_app_verify", nodeId !== undefined ? { nodeId } : {});
  }

  checkUpdate(force?: boolean): Promise<AppCheckUpdateOutput> {
    return this.callTool<AppCheckUpdateOutput>("cartex_app_check_update", force ? { force: true } : {});
  }

  upgrade(version?: string): Promise<AppUpgradeOutput> {
    return this.callTool<AppUpgradeOutput>("cartex_app_upgrade", version ? { version } : {});
  }

  async updateModelContext(text: string, resourceUri?: string): Promise<void> {
    const content: ({ type: "text"; text: string } | { type: "resource_link"; uri: string; name: string })[] = [
      { type: "text", text },
    ];
    if (resourceUri) {
      content.push({ type: "resource_link", uri: resourceUri, name: resourceUri.split("/").pop() ?? "cartex" });
    }
    await this.app.updateModelContext({ content });
  }

  async sendMessage(text: string, target: "current" | "new" = "current"): Promise<void> {
    await this.app.sendMessage({
      role: "user",
      content: [{ type: "text", text }],
      ...(target === "new" ? { _meta: { "com.google.antigravity/message": { target: "new" } } } : {}),
    });
  }

  async openFile(filePath: string): Promise<void> {
    const uri = filePath.startsWith("file://")
      ? filePath
      : filePath.startsWith("/")
        ? `file://${filePath}`
        : `file:///${filePath.replace(/^\/+/, "")}`;
    const res = await this.app.request(
      { method: "com.google.antigravity/toggle-aux-pane", params: { tabType: "fileView", uri } },
      AuxPaneResponseSchema,
    );
    if (res.isError) {
      throw new Error("当前视图不支持打开文件（仅侧边栏会话视图支持）");
    }
  }

  onFocus(cb: (focus: NodeId | null, mode?: CanvasMode) => void): () => void {
    this.focusListeners.add(cb);
    return () => this.focusListeners.delete(cb);
  }

  onStatePush(cb: (state: CanvasState) => void): () => void {
    this.stateListeners.add(cb);
    return () => this.stateListeners.delete(cb);
  }
}
