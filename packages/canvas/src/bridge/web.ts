// 本地 HTTP/SSE Web 画布桥接实现（供非 MCP-App 终端与 `cartex serve` 使用，ADR-0019）。
import type {
  CanvasMode,
  CanvasState,
  LayoutData,
  LayoutSaveScope,
  NodeId,
  ProjectWorktreeOverlayResult,
  WebCanvasClientConfig,
} from "@cartex/core";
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
  AppToolName,
  AppUpdateNoteInput,
  AppUpdateNoteOutput,
  AppUpgradeOutput,
  AppVerifyOutput,
  HostBridge,
  HostCapabilities,
} from "./types.ts";

interface AppToolHttpResponse {
  isError?: boolean;
  error?: string;
  content?: { type: string; text?: string }[];
  structuredContent?: unknown;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 瞬态用户激活过期或非安全上下文时回退到隐藏 textarea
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

export class WebHostBridge implements HostBridge {
  readonly mode = "web" as const;
  readonly kind = "web" as const;
  readonly readOnly: boolean;

  private readonly token: string;
  private readonly baseUrl: string;
  private readonly port: number;
  private eventSource: EventSource | null = null;
  private pushConnected = false;
  private lastVersion = 0;

  private focusListeners = new Set<(focus: NodeId | null, mode?: CanvasMode) => void>();
  private stateListeners = new Set<(state: CanvasState) => void>();
  private noticeListeners = new Set<(message: string) => void>();

  constructor(config: WebCanvasClientConfig) {
    this.token = config.token;
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.readOnly = config.readOnly;
    this.port = config.port;

    // 按端口保存 token 至 sessionStorage 并立即擦除地址栏 ?token= 参数（防截屏泄露）
    try {
      if (typeof window !== "undefined") {
        window.sessionStorage?.setItem(`cartex_token_${this.port}`, this.token);
        const url = new URL(window.location.href);
        if (url.searchParams.has("token")) {
          url.searchParams.delete("token");
          window.history.replaceState(null, "", url.pathname + url.search + url.hash);
        }
      }
    } catch {
      // 隐私模式或测试环境忽略 storage/history 限制
    }
  }

  getCapabilities(): HostCapabilities {
    if (this.readOnly) {
      return { message: false, updateModelContext: false };
    }
    return { message: true, updateModelContext: true };
  }

  isPushConnected(): boolean {
    return this.pushConnected;
  }

  private emitNotice(msg: string): void {
    for (const cb of this.noticeListeners) cb(msg);
  }

  async connect(): Promise<void> {
    if (typeof EventSource === "undefined" || this.eventSource) return;
    try {
      const es = new EventSource(`${this.baseUrl}/api/events`);
      this.eventSource = es;

      es.addEventListener("open", () => {
        this.pushConnected = true;
      });
      es.addEventListener("connected", () => {
        this.pushConnected = true;
      });
      es.addEventListener("error", () => {
        this.pushConnected = false;
      });
      es.addEventListener("version", () => {
        void this.getState(this.lastVersion || undefined).then((res) => {
          if (res.changed) {
            this.lastVersion = res.version;
            for (const cb of this.stateListeners) cb(res.state);
          }
        }).catch(() => {
          // 忽略偶发刷新失败，后续轮询或 SSE 会补齐
        });
      });
      es.addEventListener("focus", (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data) as { focus?: NodeId | null; mode?: CanvasMode };
          for (const cb of this.focusListeners) cb(data.focus ?? null, data.mode);
        } catch {
          // ignore malformed event
        }
      });
    } catch {
      this.pushConnected = false;
    }
  }

  disconnect(): void {
    this.pushConnected = false;
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
  }

  private async callTool<T>(name: AppToolName, args: Record<string, unknown> = {}): Promise<T> {
    const res = await fetch(`${this.baseUrl}/api/app/${encodeURIComponent(name)}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Cartex-Token": this.token,
      },
      body: JSON.stringify(args),
    });

    const data = (await res.json().catch(() => ({}))) as AppToolHttpResponse;
    if (!res.ok || data.isError) {
      const msg =
        data.error ??
        data.content?.find((c) => c.type === "text" && c.text)?.text ??
        `调用 ${name} 失败（HTTP ${res.status}）`;
      const err = new Error(msg) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }
    if (data.structuredContent === undefined) {
      throw new Error(`工具 ${name} 未返回结构化结果`);
    }
    return data.structuredContent as T;
  }

  async getState(sinceVersion?: number): Promise<AppGetStateOutput> {
    const out = await this.callTool<AppGetStateOutput>(
      "cartex_app_get_state",
      sinceVersion !== undefined ? { sinceVersion } : {},
    );
    this.lastVersion = out.version;
    return out;
  }

  async switchWorkspace(repoRoot: string): Promise<AppGetStateOutput> {
    const out = await this.callTool<AppGetStateOutput>("cartex_app_get_state", { switchRepoRoot: repoRoot });
    this.lastVersion = out.version;
    return out;
  }

  async setWorkspacePinned(pinned: boolean): Promise<AppGetStateOutput> {
    const out = await this.callTool<AppGetStateOutput>("cartex_app_get_state", { pinWorkspace: pinned });
    this.lastVersion = out.version;
    return out;
  }

  async refreshWorkspaces(): Promise<AppGetStateOutput> {
    const out = await this.callTool<AppGetStateOutput>("cartex_app_get_state", { refreshWorkspaces: true });
    this.lastVersion = out.version;
    return out;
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
      layout,
      ...(scope !== undefined ? { scope } : {}),
      ...(resetPersonal !== undefined ? { resetPersonal } : {}),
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

  getWorktreeOverlay(force?: boolean): Promise<ProjectWorktreeOverlayResult> {
    return this.callTool("cartex_app_get_worktree_overlay", force ? { force: true } : {});
  }

  refreshReality(): Promise<AppRefreshRealityOutput> {
    return this.callTool("cartex_app_refresh_reality", {});
  }

  verify(nodeId?: NodeId): Promise<AppVerifyOutput> {
    return this.callTool("cartex_app_verify", nodeId !== undefined ? { nodeId } : {});
  }

  checkUpdate(force?: boolean): Promise<AppCheckUpdateOutput> {
    return this.callTool("cartex_app_check_update", force ? { force: true } : {});
  }

  upgrade(version?: string): Promise<AppUpgradeOutput> {
    return this.callTool("cartex_app_upgrade", version ? { version } : {});
  }

  async updateModelContext(text: string): Promise<void> {
    const ok = await copyTextToClipboard(text);
    this.emitNotice(ok ? "已复制架构上下文到剪贴板，请粘贴发送给你的 AI Agent。" : "无法自动写入剪贴板，请检查浏览器权限。");
  }

  async sendMessage(text: string): Promise<void> {
    const ok = await copyTextToClipboard(text);
    if (!ok) {
      throw new Error("无法自动写入剪贴板，请检查浏览器剪贴板权限后重试。");
    }
    this.emitNotice("已复制指令到剪贴板，请粘贴发送给你的 AI Agent。");
  }

  async openFile(filePath: string): Promise<void> {
    const ok = await copyTextToClipboard(filePath);
    this.emitNotice(ok ? `已复制文件路径：${filePath}` : `文件路径：${filePath}`);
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
}
