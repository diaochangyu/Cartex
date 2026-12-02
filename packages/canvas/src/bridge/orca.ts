// Orca Desktop 原生插件侧栏桥接实现（通过 window.orca.plugin RPC 与插件后台 Worker 通信）。
import type {
  CanvasMode,
  CanvasState,
  LayoutData,
  LayoutSaveScope,
  NodeId,
  ProjectWorktreeOverlayResult,
} from "@cartex/core";
import {
  OrcaBridgeError,
  type AppCheckUpdateOutput,
  type AppConfirmCriterionInput,
  type AppConfirmCriterionOutput,
  type AppGetContractDiffInput,
  type AppGetContractDiffOutput,
  type AppGetHistoryAtlasOutput,
  type AppGetSnapshotOutput,
  type AppGetStateOutput,
  type AppListHistoryOutput,
  type AppMarkReviewedInput,
  type AppMarkReviewedOutput,
  type AppRefreshRealityOutput,
  type AppReviewProposalInput,
  type AppReviewProposalOutput,
  type AppSaveLayoutOutput,
  type AppSetMaturityInput,
  type AppSetMaturityOutput,
  type AppToolName,
  type AppUpdateNoteInput,
  type AppUpdateNoteOutput,
  type AppUpgradeOutput,
  type AppVerifyOutput,
  type HostBridge,
  type HostCapabilities,
  type OrcaAgentStatusChangedEvent,
  type OrcaBridgeErrorCode,
  type OrcaConfigureRemoteHubInput,
  type OrcaConfigureRemoteHubOutput,
  type OrcaFocusWorkspaceOutput,
  type OrcaHostContext,
  type OrcaOverlayInvalidatedEvent,
  type OrcaTestRemoteHubInput,
  type OrcaTestRemoteHubOutput,
} from "./types.ts";

export interface OrcaDisposable {
  dispose(): void;
}

export interface OrcaWindowApi {
  plugin: {
    request(name: string, input?: unknown, options?: { timeoutMs?: number }): Promise<unknown>;
    on(event: string, handler: (payload: unknown) => void): OrcaDisposable;
  };
  on?(event: "theme", handler: (payload: { colorScheme: "light" | "dark" }) => void): OrcaDisposable;
  shell?: {
    openExternal(url: string): Promise<{ opened: boolean }>;
  };
}

interface OrcaToolRpcResult {
  ok: boolean;
  data?: unknown;
  error?: string;
  code?: OrcaBridgeErrorCode;
  hostId?: string;
  workspacePath?: string;
}

interface OrcaSendToAgentResult {
  ok: boolean;
  method?: "terminal" | "launch" | "clipboard";
  error?: string;
}

interface OrcaOpenFileResult {
  ok: boolean;
  error?: string;
}

function getOrcaWindow(): OrcaWindowApi | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as Window & { orca?: OrcaWindowApi }).orca;
}

export function isOrcaPanelEnvironment(): boolean {
  const orca = getOrcaWindow();
  return Boolean(orca?.plugin && typeof orca.plugin.request === "function");
}

export function applyOrcaColorScheme(colorScheme: "light" | "dark"): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.theme = colorScheme;
  root.style.colorScheme = colorScheme;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 忽略剪贴板 API 限制，回退至 textarea
    }
  }
  if (typeof document !== "undefined") {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      ta.style.pointerEvents = "none";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
  return false;
}

function stripFileUriPrefix(filePath: string): string {
  if (!filePath.startsWith("file://")) return filePath;
  try {
    const u = new URL(filePath);
    return decodeURIComponent(u.pathname);
  } catch {
    return filePath.replace(/^file:\/\//, "");
  }
}

export class OrcaHostBridge implements HostBridge {
  readonly mode = "orca" as const;
  readonly kind = "orca" as const;

  private connected = false;
  private latestContext: OrcaHostContext | null = null;
  private disposables: OrcaDisposable[] = [];

  private readonly focusListeners = new Set<(focus: NodeId | null, mode?: CanvasMode) => void>();
  private readonly stateListeners = new Set<(state: CanvasState) => void>();
  private readonly noticeListeners = new Set<(message: string) => void>();
  private readonly contextListeners = new Set<(ctx: OrcaHostContext) => void>();
  private readonly agentStatusListeners = new Set<(ev: OrcaAgentStatusChangedEvent) => void>();
  private readonly overlayInvalidatedListeners = new Set<(ev: OrcaOverlayInvalidatedEvent) => void>();
  private readonly themeListeners = new Set<(colorScheme: "light" | "dark") => void>();

  private requireOrca(): OrcaWindowApi {
    const orca = getOrcaWindow();
    if (!orca?.plugin?.request) {
      throw new OrcaBridgeError("未检测到 Orca 插件宿主环境（window.orca.plugin 不可用）", {
        code: "backend_unreachable",
      });
    }
    return orca;
  }

  private emitNotice(msg: string): void {
    for (const cb of this.noticeListeners) cb(msg);
  }

  getCapabilities(): HostCapabilities {
    return { message: true, updateModelContext: true };
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    const orca = this.requireOrca();
    this.connected = true;

    // P2-4: 初始化同步当前 Orca 主题，避免亮色模式下首帧闪烁
    const initialScheme =
      (orca as { theme?: { colorScheme?: string } }).theme?.colorScheme ??
      (typeof document !== "undefined" && document.documentElement.classList.contains("light")
        ? "light"
        : typeof document !== "undefined" && document.documentElement.classList.contains("dark")
          ? "dark"
          : undefined);
    if (initialScheme === "light" || initialScheme === "dark") {
      applyOrcaColorScheme(initialScheme);
    }

    if (typeof orca.on === "function") {
      const themeDisp = orca.on("theme", (payload) => {
        const scheme = payload?.colorScheme;
        if (scheme === "light" || scheme === "dark") {
          applyOrcaColorScheme(scheme);
          for (const cb of this.themeListeners) cb(scheme);
        }
      });
      if (themeDisp) this.disposables.push(themeDisp);
    }

    if (typeof orca.plugin.on === "function") {
      this.disposables.push(
        orca.plugin.on("cartex.contextChanged", (payload) => {
          if (!payload || typeof payload !== "object") return;
          const ctx = payload as OrcaHostContext;
          this.latestContext = ctx;
          for (const cb of this.contextListeners) cb(ctx);
        }),
      );
      this.disposables.push(
        orca.plugin.on("cartex.agentStatusChanged", (payload) => {
          if (!payload || typeof payload !== "object") return;
          const ev = payload as OrcaAgentStatusChangedEvent;
          if (this.latestContext && ev.agentStates) {
            this.latestContext = { ...this.latestContext, agentStates: ev.agentStates };
          }
          for (const cb of this.agentStatusListeners) cb(ev);
        }),
      );
      this.disposables.push(
        orca.plugin.on("cartex.overlayInvalidated", (payload) => {
          if (!payload || typeof payload !== "object") return;
          const ev = payload as OrcaOverlayInvalidatedEvent;
          for (const cb of this.overlayInvalidatedListeners) cb(ev);
        }),
      );
    }

    try {
      const ctx = await this.getOrcaContext();
      this.latestContext = ctx;
      for (const cb of this.contextListeners) cb(ctx);
    } catch {
      // 首次拉取上下文失败不阻塞连接，后续 cartex.tool 会给出精确错误码
    }
  }

  disconnect(): void {
    for (const d of this.disposables) {
      try {
        d.dispose();
      } catch {
        // ignore dispose errors
      }
    }
    this.disposables = [];
    this.connected = false;
  }

  private async callTool<T>(
    tool: AppToolName,
    args: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<T> {
    const orca = this.requireOrca();
    const raw = (await orca.plugin.request(
      "cartex.tool",
      { tool, args },
      timeoutMs !== undefined ? { timeoutMs } : undefined,
    )) as OrcaToolRpcResult | undefined;

    if (!raw || raw.ok !== true) {
      throw new OrcaBridgeError(raw?.error || `调用 ${tool} 失败`, {
        ...(raw?.code !== undefined ? { code: raw.code } : {}),
        ...(raw?.hostId !== undefined ? { hostId: raw.hostId } : {}),
        ...(raw?.workspacePath !== undefined ? { workspacePath: raw.workspacePath } : {}),
      });
    }
    return raw.data as T;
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

  async setWorkspacePinned(pinned: boolean): Promise<AppGetStateOutput> {
    const orca = this.requireOrca();
    await orca.plugin.request("cartex.setWorkspacePinned", { pinned });
    if (this.latestContext) {
      this.latestContext = { ...this.latestContext, workspacePinned: pinned };
    }
    return this.callTool<AppGetStateOutput>("cartex_app_get_state", { pinWorkspace: pinned });
  }

  refreshWorkspaces(): Promise<AppGetStateOutput> {
    return this.callTool<AppGetStateOutput>("cartex_app_get_state", { refreshWorkspaces: true });
  }

  getWorktreeOverlay(force?: boolean): Promise<ProjectWorktreeOverlayResult> {
    return this.callTool<ProjectWorktreeOverlayResult>(
      "cartex_app_get_worktree_overlay",
      force ? { force: true } : {},
    );
  }

  reviewProposal(input: AppReviewProposalInput): Promise<AppReviewProposalOutput> {
    return this.callTool("cartex_app_review_proposal", input as unknown as Record<string, unknown>);
  }

  setMaturity(input: AppSetMaturityInput): Promise<AppSetMaturityOutput> {
    return this.callTool("cartex_app_set_maturity", input as unknown as Record<string, unknown>);
  }

  confirmCriterion(input: AppConfirmCriterionInput): Promise<AppConfirmCriterionOutput> {
    return this.callTool("cartex_app_confirm_criterion", input as unknown as Record<string, unknown>);
  }

  updateNote(input: AppUpdateNoteInput): Promise<AppUpdateNoteOutput> {
    return this.callTool("cartex_app_update_note", input as unknown as Record<string, unknown>);
  }

  saveLayout(layout: LayoutData, scope?: LayoutSaveScope, resetPersonal?: boolean): Promise<AppSaveLayoutOutput> {
    return this.callTool("cartex_app_save_layout", {
      ...(resetPersonal ? { resetPersonal: true } : { layout }),
      ...(scope !== undefined ? { scope } : {}),
    });
  }

  markReviewed(input: AppMarkReviewedInput): Promise<AppMarkReviewedOutput> {
    return this.callTool("cartex_app_mark_reviewed", input as unknown as Record<string, unknown>);
  }

  listHistory(limit?: number, offset?: number): Promise<AppListHistoryOutput> {
    return this.callTool("cartex_app_list_history", {
      ...(limit !== undefined ? { limit } : {}),
      ...(offset !== undefined ? { offset } : {}),
    });
  }

  getHistorySnapshot(sha: string, prevSha?: string): Promise<AppGetSnapshotOutput> {
    return this.callTool("cartex_app_get_snapshot", {
      sha,
      ...(prevSha !== undefined ? { prevSha } : {}),
    });
  }

  getHistoryAtlas(limit?: number, offset?: number): Promise<AppGetHistoryAtlasOutput> {
    return this.callTool("cartex_app_get_history_atlas", {
      ...(limit !== undefined ? { limit } : {}),
      ...(offset !== undefined ? { offset } : {}),
    });
  }

  getContractDiff(input: AppGetContractDiffInput): Promise<AppGetContractDiffOutput> {
    return this.callTool("cartex_app_get_contract_diff", input as unknown as Record<string, unknown>);
  }

  refreshReality(): Promise<AppRefreshRealityOutput> {
    return this.callTool("cartex_app_refresh_reality", {}, 60_000);
  }

  verify(nodeId?: NodeId): Promise<AppVerifyOutput> {
    return this.callTool("cartex_app_verify", nodeId !== undefined ? { nodeId } : {}, 120_000);
  }

  checkUpdate(force?: boolean): Promise<AppCheckUpdateOutput> {
    return this.callTool("cartex_app_check_update", force ? { force: true } : {});
  }

  upgrade(version?: string): Promise<AppUpgradeOutput> {
    return this.callTool("cartex_app_upgrade", version ? { version } : {}, 120_000);
  }

  async updateModelContext(text: string): Promise<void> {
    const ok = await copyTextToClipboard(text);
    this.emitNotice(ok ? "已复制架构上下文到剪贴板，可粘贴发送给 Orca Agent。" : "无法自动写入剪贴板，请检查权限。");
  }

  async sendMessage(text: string, target: "current" | "new" = "current"): Promise<void> {
    const orca = this.requireOrca();
    const workspacePath = this.latestContext?.workspacePath;
    const res = (await orca.plugin.request("cartex.sendToAgent", {
      prompt: text,
      target,
      ...(workspacePath ? { workspacePath } : {}),
    })) as OrcaSendToAgentResult | undefined;

    if (res?.method === "clipboard") {
      const copied = await copyTextToClipboard(text);
      this.emitNotice(
        copied
          ? "当前工作区无活跃终端，已复制指令到剪贴板，请直接粘贴发送给 Agent。"
          : res.error || "当前工作区无活跃终端，且剪贴板写入失败，请手动复制指令。",
      );
      return;
    }

    if (!res?.ok) {
      throw new Error(res?.error || "向 Orca Agent 发送指令失败");
    }
    if (res.method === "launch") {
      this.emitNotice("已在新 Agent 终端启动并投递指令。");
    } else {
      this.emitNotice("已将指令发送到当前 Orca Agent 终端。");
    }
  }

  async openFile(filePath: string): Promise<void> {
    const orca = this.requireOrca();
    const workspacePath = this.latestContext?.workspacePath;
    const normalizedPath = stripFileUriPrefix(filePath);
    const res = (await orca.plugin.request("cartex.openFile", {
      filePath: normalizedPath,
      ...(workspacePath ? { workspacePath } : {}),
    })) as OrcaOpenFileResult | undefined;
    if (!res?.ok) {
      throw new Error(res?.error || `无法在 Orca 中打开文件：${normalizedPath}`);
    }
  }

  async openLink(url: string): Promise<void> {
    if (/^https?:\/\//i.test(url)) {
      const orca = getOrcaWindow();
      if (orca?.shell?.openExternal) {
        await orca.shell.openExternal(url);
        return;
      }
      if (typeof window !== "undefined") {
        window.open(url, "_blank", "noopener,noreferrer");
      }
      return;
    }
    await this.openFile(url);
  }

  async getOrcaContext(): Promise<OrcaHostContext> {
    const orca = this.requireOrca();
    const ctx = (await orca.plugin.request("cartex.context")) as OrcaHostContext;
    this.latestContext = ctx;
    return ctx;
  }

  async configureRemoteHub(input: OrcaConfigureRemoteHubInput): Promise<OrcaConfigureRemoteHubOutput> {
    const orca = this.requireOrca();
    return (await orca.plugin.request("cartex.configureRemoteHub", input)) as OrcaConfigureRemoteHubOutput;
  }

  async testRemoteHub(input: OrcaTestRemoteHubInput): Promise<OrcaTestRemoteHubOutput> {
    const orca = this.requireOrca();
    return (await orca.plugin.request("cartex.testRemoteHub", input)) as OrcaTestRemoteHubOutput;
  }

  async focusWorkspace(repoRoot: string): Promise<OrcaFocusWorkspaceOutput> {
    const orca = this.requireOrca();
    return (await orca.plugin.request("cartex.focusWorkspace", { repoRoot })) as OrcaFocusWorkspaceOutput;
  }

  onFocus(cb: (focus: NodeId | null, mode?: CanvasMode) => void): () => void {
    this.focusListeners.add(cb);
    return () => this.focusListeners.delete(cb);
  }

  onStatePush(cb: (state: CanvasState) => void): () => void {
    this.stateListeners.add(cb);
    return () => this.stateListeners.delete(cb);
  }

  onNotice(cb: (message: string) => void): () => void {
    this.noticeListeners.add(cb);
    return () => this.noticeListeners.delete(cb);
  }

  onOrcaContextChange(cb: (ctx: OrcaHostContext) => void): () => void {
    this.contextListeners.add(cb);
    return () => this.contextListeners.delete(cb);
  }

  onOrcaAgentStatus(cb: (ev: OrcaAgentStatusChangedEvent) => void): () => void {
    this.agentStatusListeners.add(cb);
    return () => this.agentStatusListeners.delete(cb);
  }

  onOverlayInvalidated(cb: (ev: OrcaOverlayInvalidatedEvent) => void): () => void {
    this.overlayInvalidatedListeners.add(cb);
    return () => this.overlayInvalidatedListeners.delete(cb);
  }

  onThemeChange(cb: (colorScheme: "light" | "dark") => void): () => void {
    this.themeListeners.add(cb);
    return () => this.themeListeners.delete(cb);
  }
}
