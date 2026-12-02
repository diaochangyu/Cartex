// 内存 MockHostBridge：用于单元测试与独立浏览器预览（不依赖宿主环境）。
import type {
  CanvasMode,
  CanvasState,
  HistoryListResult,
  HistorySnapshotResult,
  LayoutData,
  LayoutSaveScope,
  Maturity,
  NodeId,
  Note,
  ProjectWorktreeOverlayResult,
} from "@cartex/core";
import type {
  AppConfirmCriterionInput,
  AppConfirmCriterionOutput,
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
  AppVerifyOutput,
  HostBridge,
} from "./types.ts";

export interface RecordedHostAction {
  kind: "updateModelContext" | "sendMessage" | "openFile";
  payload: Record<string, unknown>;
}

export class MockHostBridge implements HostBridge {
  readonly mode = "mock" as const;
  private state: CanvasState;
  private historyList: HistoryListResult = { commits: [] };
  private historySnapshots: Record<string, HistorySnapshotResult> = {};
  private worktreeOverlay: ProjectWorktreeOverlayResult | null = null;
  readonly actions: RecordedHostAction[] = [];
  readonly toolCalls: { name: string; input: unknown }[] = [];
  private readonly focusListeners = new Set<(focus: NodeId | null, mode?: CanvasMode) => void>();
  private readonly stateListeners = new Set<(state: CanvasState) => void>();

  constructor(initialState: CanvasState) {
    this.state = structuredClone(initialState);
  }

  setHistoryData(list: HistoryListResult, snapshots: Record<string, HistorySnapshotResult>): void {
    this.historyList = structuredClone(list);
    this.historySnapshots = structuredClone(snapshots);
  }

  setWorktreeOverlay(overlay: ProjectWorktreeOverlayResult | null): void {
    this.worktreeOverlay = overlay ? structuredClone(overlay) : null;
  }

  get currentState(): CanvasState {
    return this.state;
  }

  pushExternalState(next: CanvasState): void {
    this.state = structuredClone(next);
    for (const cb of this.stateListeners) cb(this.state);
  }

  emitFocus(focus: NodeId | null, mode?: CanvasMode): void {
    for (const cb of this.focusListeners) cb(focus, mode);
  }

  async connect(): Promise<void> {
    // 内存桥接无需握手
  }

  async getState(sinceVersion?: number): Promise<AppGetStateOutput> {
    this.toolCalls.push({ name: "cartex_app_get_state", input: { sinceVersion } });
    if (sinceVersion !== undefined && sinceVersion === this.state.version) {
      return { changed: false, version: this.state.version };
    }
    return { changed: true, version: this.state.version, state: structuredClone(this.state) };
  }

  async reviewProposal(input: AppReviewProposalInput): Promise<AppReviewProposalOutput> {
    this.toolCalls.push({ name: "cartex_app_review_proposal", input });
    const prop = this.state.proposals.find((p) => p.id === input.proposalId);
    if (!prop) throw new Error(`提议 ${input.proposalId} 不存在`);
    const nextStatus =
      input.decision === "approve"
        ? "approved"
        : input.decision === "approve_partial"
          ? "partial"
          : input.decision === "reject"
            ? "rejected"
            : "reverted";
    prop.status = nextStatus;
    prop.review = {
      decision: input.decision,
      decidedAt: new Date().toISOString(),
      ...(input.comment !== undefined ? { comment: input.comment } : {}),
      ...(input.opIndices !== undefined ? { approvedOpIndices: input.opIndices } : {}),
    };
    this.state.version += 1;
    return { proposal: structuredClone(prop), stalePropagated: [], message: `已处理提议 ${prop.id}` };
  }

  async setMaturity(input: AppSetMaturityInput): Promise<AppSetMaturityOutput> {
    this.toolCalls.push({ name: "cartex_app_set_maturity", input });
    const node = this.state.nodes.find((n) => n.id === input.nodeId);
    if (!node || node.kind !== "module") throw new Error(`模块 ${input.nodeId} 不存在`);
    const previousMaturity: Maturity = node.maturity;
    const nextMaturity: Maturity =
      input.action === "lock" || input.action === "confirm_no_impact"
        ? "locked"
        : input.action === "unlock"
          ? "draft"
          : "deprecated";
    node.maturity = nextMaturity;
    this.state.version += 1;
    return {
      nodeId: input.nodeId,
      previousMaturity,
      nextMaturity,
      alignedEdges: [],
      stalePropagated: [],
      warnings: [],
    };
  }

  async confirmCriterion(input: AppConfirmCriterionInput): Promise<AppConfirmCriterionOutput> {
    this.toolCalls.push({ name: "cartex_app_confirm_criterion", input });
    const node = this.state.nodes.find((n) => n.id === input.nodeId);
    if (!node || node.kind !== "module") throw new Error(`模块 ${input.nodeId} 不存在`);
    const c = node.criteria.find((x) => x.id === input.criterionId);
    if (!c) throw new Error(`条款 ${input.criterionId} 不存在`);
    c.confirmed = input.confirmed;
    this.state.version += 1;
    return { ...input };
  }

  async updateNote(input: AppUpdateNoteInput): Promise<AppUpdateNoteOutput> {
    this.toolCalls.push({ name: "cartex_app_update_note", input });
    if (input.action === "create") {
      const note: Note = {
        id: input.id ?? `note-${this.state.notes.length + 1}`,
        target: input.target ?? { node: this.state.nodes[0]?.id ?? "unknown" },
        status: "open",
        author: "human",
        ...(input.title !== undefined ? { title: input.title } : {}),
        created: new Date().toISOString(),
        body: input.body ?? "",
      };
      this.state.notes.push(note);
      this.state.version += 1;
      return { note: structuredClone(note) };
    }
    const existing = this.state.notes.find((n) => n.id === input.id);
    if (!existing) throw new Error(`批注 ${input.id ?? ""} 不存在`);
    if (input.action === "close") existing.status = "closed";
    else if (input.action === "wontfix") existing.status = "wontfix";
    else if (input.action === "reopen") existing.status = "open";
    if (input.body) existing.body = `${existing.body.trimEnd()}\n\n---\n**human**:\n${input.body}\n`;
    this.state.version += 1;
    return { note: structuredClone(existing) };
  }

  async saveLayout(layout: LayoutData, scope: LayoutSaveScope = "personal", resetPersonal = false): Promise<AppSaveLayoutOutput> {
    this.toolCalls.push({ name: "cartex_app_save_layout", input: { layout, scope, resetPersonal } });
    if (resetPersonal) {
      this.state.hasPersonalLayoutOverride = false;
      this.state.version += 1;
      return { version: this.state.version, layout: structuredClone(this.state.layout), scope: "shared", hasPersonalLayoutOverride: false };
    }
    this.state.layout = structuredClone(layout);
    this.state.hasPersonalLayoutOverride = scope === "personal";
    this.state.version += 1;
    return {
      version: this.state.version,
      layout: structuredClone(layout),
      scope,
      hasPersonalLayoutOverride: scope === "personal",
    };
  }

  async markReviewed(input: AppMarkReviewedInput): Promise<AppMarkReviewedOutput> {
    this.toolCalls.push({ name: "cartex_app_mark_reviewed", input });
    if (input.entityKind === "node") {
      const n = this.state.nodes.find((x) => x.id === input.id);
      if (n) n.reviewed = input.reviewed;
    } else {
      const e = this.state.edges.find((x) => x.id === input.id);
      if (e) e.reviewed = input.reviewed;
    }
    this.state.version += 1;
    return { ...input };
  }

  async listHistory(limit?: number): Promise<AppListHistoryOutput> {
    this.toolCalls.push({ name: "cartex_app_list_history", input: { limit } });
    return structuredClone(this.historyList);
  }

  async getHistorySnapshot(sha: string, prevSha?: string): Promise<AppGetSnapshotOutput> {
    this.toolCalls.push({ name: "cartex_app_get_snapshot", input: { sha, prevSha } });
    const hit = this.historySnapshots[sha];
    if (!hit) throw new Error(`快照 ${sha} 不存在`);
    return structuredClone(hit);
  }

  async getWorktreeOverlay(force?: boolean): Promise<ProjectWorktreeOverlayResult> {
    this.toolCalls.push({ name: "cartex_app_get_worktree_overlay", input: force ? { force: true } : {} });
    if (this.worktreeOverlay) return structuredClone(this.worktreeOverlay);
    const repoRoot = this.state.repoRoot ?? "/mock";
    return {
      projectKey: "mock",
      projectName: this.state.system.name,
      baselineRepoRoot: repoRoot,
      baselineInitialized: !this.state.uninitialized,
      activeRepoRoot: repoRoot,
      worktrees: [
        {
          repoRoot,
          name: this.state.system.name,
          isMainRepo: true,
          initialized: !this.state.uninitialized,
          changedFiles: [],
          touchedNodes: [],
          touchedContracts: [],
          dirtyCount: 0,
          aheadCount: 0,
        },
      ],
      conflicts: [],
      scannedAt: new Date().toISOString(),
    };
  }

  async refreshReality(): Promise<AppRefreshRealityOutput> {
    this.toolCalls.push({ name: "cartex_app_refresh_reality", input: {} });
    delete this.state.realityStale;
    const now = new Date().toISOString();
    this.state.realityUpdatedAt = now;
    this.state.version += 1;
    return {
      version: this.state.version,
      realityUpdatedAt: now,
      totalFiles: this.state.reality?.totalFiles ?? 0,
      unownedFiles: this.state.reality?.unownedFiles.length ?? 0,
      dependencyCount: this.state.reality?.dependencies.length ?? 0,
      durationMs: 12,
    };
  }

  async verify(nodeId?: NodeId): Promise<AppVerifyOutput> {
    this.toolCalls.push({ name: "cartex_app_verify", input: nodeId !== undefined ? { nodeId } : {} });
    const targets = this.state.nodes.filter(
      (n) => n.kind === "module" && Boolean(n.verify_cmd) && (nodeId === undefined || n.id === nodeId),
    );
    const outcomes = targets.map((n) => {
      if (n.kind !== "module") throw new Error("unreachable");
      const prev = n.maturity;
      const unconfirmed = n.criteria.filter((c) => !c.confirmed).map((c) => c.id);
      const blockedReasons: string[] = [];
      if (prev === "draft" || prev === "deprecated") {
        blockedReasons.push(`模块处于 ${prev} 状态，需先锁定`);
      }
      if (unconfirmed.length > 0) {
        blockedReasons.push(`存在未确认的验收条款：${unconfirmed.join("、")}`);
      }
      const next = blockedReasons.length === 0 ? "verified" : prev;
      if (next !== prev) n.maturity = next;
      return {
        node: n.id,
        previousMaturity: prev,
        nextMaturity: next,
        changed: next !== prev,
        blockedReasons,
        alignedEdges: [],
      };
    });
    this.state.version += 1;
    return {
      stalePropagated: [],
      claimConflicts: [],
      reconcile: this.state.reconcile ?? {
        diffs: [],
        counts: { violation: 0, hint: 0, info: 0 },
        coverage: { totalFiles: 0, unownedFiles: 0, ownedRatio: 1 },
        observability: { observable: 0, unobservable: 0, observableRatio: 1 },
        blockedFromVerified: [],
      },
      outcomes,
    };
  }

  async updateModelContext(text: string, resourceUri?: string): Promise<void> {
    this.actions.push({ kind: "updateModelContext", payload: { text, ...(resourceUri ? { resourceUri } : {}) } });
  }

  async sendMessage(text: string, target: "current" | "new" = "current"): Promise<void> {
    this.actions.push({ kind: "sendMessage", payload: { text, target } });
  }

  async openFile(filePath: string): Promise<void> {
    this.actions.push({ kind: "openFile", payload: { filePath } });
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
