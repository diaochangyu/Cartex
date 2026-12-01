// MCP Server、Canvas 与多宿主适配层共享的跨包数据结构（提议、画布状态、布局、验真结果与工具 RPC 协议）。
import type { AlignmentReport } from "./alignment.ts";
import type { ImpactResult } from "./impact.ts";
import type { InferRefinement, InferResult, InferTask } from "./infer-eval.ts";
import type { Issue } from "./issues.ts";
import type { CoverageMatrix, RealityGraph } from "./reality.ts";
import type { ReconcileResult } from "./reconcile.ts";
import type { RenameSuspect } from "./renames.ts";
import type { CartexEdge, CartexNode, Maturity, NodeId, Note, NoteTarget, System } from "./schema.ts";
import type { ContextSlice } from "./slice.ts";

/** 跨宿主人权治理工具（cartex_app_*）的注册与启用策略（ADR-0019）。 */
export type AppToolsMode = "auto" | "enabled" | "disabled";

/** 本地 HTTP/SSE Web 画布服务端注入至前端的配置对象。 */
export interface WebCanvasClientConfig {
  /** 当前浏览器会话使用的认证 Token（readToken 或 writeToken）。 */
  token: string;
  /** 本地画布基础 URL（例如 `http://127.0.0.1:51234`）。 */
  baseUrl: string;
  /** 是否处于只读模式（`readToken` 时为 `true`，禁用全部写操作）。 */
  readOnly: boolean;
  /** 服务端实际监听端口（用于按端口隔离 sessionStorage / Cookie）。 */
  port: number;
}

/** 提议生效区域：draft 先生效后审，locked 先审后生效（ADR-0007）。 */
export type ProposalZone = "draft" | "locked";

export type ProposalStatus = "applied" | "pending" | "approved" | "partial" | "rejected" | "reverted";

export type ProposalOp =
  | { op: "create_node"; node: CartexNode }
  | { op: "update_node"; id: NodeId; patch: Record<string, unknown> }
  | { op: "delete_node"; id: NodeId }
  | { op: "create_edge"; edge: CartexEdge }
  | { op: "update_edge"; id: string; patch: Record<string, unknown> }
  | { op: "delete_edge"; id: string }
  | { op: "update_system"; patch: Record<string, unknown> }
  | { op: "write_contract"; path: string; content: string };

export type ProposalDecision = "approve" | "approve_partial" | "reject" | "revert";

export interface ProposalReview {
  decision: ProposalDecision;
  decidedAt: string;
  comment?: string;
  approvedOpIndices?: number[];
}

/** AI 对意图图的一组修改提议，持久化于 `.cartex/.runtime/proposals/<id>.json`。 */
export interface Proposal {
  id: string;
  createdAt: string;
  author: "ai";
  reason: string;
  zone: ProposalZone;
  status: ProposalStatus;
  /** 已归一化的操作列表（包含完整默认字段与推导出的 edge.id）。 */
  ops: ProposalOp[];
  /** 提议所基于的 `.cartex/` 相对文件路径 → sha256 前 12 位（不存在时为 `"absent"`）。 */
  baseHashes: Record<string, string>;
  /** draft 区先生效后审时记录的原文件内容（`null` 表示原文件不存在），供一键撤回。 */
  rollbackSnapshots?: Record<string, string | null>;
  /** draft 区先生效后写入磁盘时的文件哈希，撤回前用于防止覆盖后续修改。 */
  appliedHashes?: Record<string, string>;
  review?: ProposalReview;
}

/** `.cartex/layout.json` 中保存的纯视觉布局信息。 */
export type LayoutData = Record<string, unknown>;

/** 布局保存作用域：personal 写入 `.cartex/.runtime/ui-state.json`，shared 写入 `.cartex/layout.json`。 */
export type LayoutSaveScope = "personal" | "shared";

/** Git 历史中的一次 `.cartex/` 架构提交记录。 */
export interface HistoryCommit {
  sha: string;
  shortSha: string;
  subject: string;
  author: string;
  date: string;
  changedFiles?: string[];
}

export interface HistoryListResult {
  commits: HistoryCommit[];
  /** 超过 limit 时额外读取的一条前驱提交 SHA，供第 limit 帧计算真实 diff。 */
  oldestPrevSha?: string;
  /** 是否触及浅克隆历史边界。 */
  shallowBoundary?: boolean;
  /** 当前工作区 Git HEAD SHA（40 位）。 */
  headSha?: string;
  /** 非 Git 仓库或无提交历史时的提示信息。 */
  warning?: string;
}

export type GraphNodeDiffKind = "added" | "removed" | "modified";

export interface GraphNodeDiff {
  id: NodeId;
  name: string;
  kind: GraphNodeDiffKind;
  previousMaturity?: Maturity;
  nextMaturity?: Maturity;
  changedFields: string[];
}

export interface GraphEdgeDiff {
  id: string;
  from: NodeId;
  to: NodeId;
  edgeKind: CartexEdge["kind"];
  kind: GraphNodeDiffKind;
  changedFields: string[];
}

export interface IntentGraphDiff {
  fromSha: string | null;
  toSha: string;
  nodes: GraphNodeDiff[];
  edges: GraphEdgeDiff[];
  rulesChanged: boolean;
  renames: RenameSuspect[];
  summary: {
    addedNodes: number;
    removedNodes: number;
    modifiedNodes: number;
    addedEdges: number;
    removedEdges: number;
    modifiedEdges: number;
  };
}

export type HistorySnapshotResult =
  | {
      ok: true;
      commit: HistoryCommit;
      prevSha: string | null;
      state: CanvasState;
      /** 相对前驱提交的图级 Diff；触及浅克隆裁剪边界且无法读取父提交时省略。 */
      diff?: IntentGraphDiff;
      /** 历史帧存在未命中该帧 layout.json 的可见节点时为 true，触发 ELK 统一重排。 */
      needsAutoLayout?: boolean;
    }
  | {
      ok: false;
      commit: HistoryCommit;
      prevSha: string | null;
      error: string;
    };

export type CanvasMode = "overview" | "impact" | "diff" | "proposals";

export interface FocusRequest {
  seq: number;
  focus: NodeId | null;
  mode: CanvasMode;
}

export interface MilestoneGap {
  node: NodeId;
  current: Maturity | "missing";
  target: "draft" | "locked" | "verified";
}

export interface MilestoneProgress {
  id: string;
  name: string;
  summary?: string;
  due?: string;
  total: number;
  reached: number;
  remaining: MilestoneGap[];
}

export interface VerifyNodeOutcome {
  node: NodeId;
  previousMaturity: Maturity;
  nextMaturity: Maturity;
  changed: boolean;
  alignedEdges: string[];
  coverage?: CoverageMatrix;
  blockedReasons: string[];
  error?: string;
}

export interface ProposeResult {
  proposal: Proposal;
  stalePropagated: NodeId[];
  message: string;
}

export interface ReviewProposalResult {
  proposal: Proposal;
  stalePropagated: NodeId[];
  message: string;
}

export interface SetMaturityResult {
  nodeId: NodeId;
  previousMaturity: Maturity;
  nextMaturity: Maturity;
  alignedEdges: string[];
  stalePropagated: NodeId[];
  warnings: string[];
}

export interface VerifyRunResult {
  outcomes: VerifyNodeOutcome[];
  stalePropagated: NodeId[];
  reconcile: ReconcileResult;
  claimConflicts: { file: string; claimants: NodeId[] }[];
}

/** 画布顶部/冷启动页可切换的工作区候选项。 */
export interface WorkspaceOption {
  repoRoot: string;
  name: string;
  initialized: boolean;
  active: boolean;
}

/** 画布轮询获取的完整状态快照（ADR-0009）。 */
export interface CanvasState {
  version: number;
  /** 仓库绝对路径，供画布构造合法 `file:///...` URI 打开源码与契约文件。 */
  repoRoot?: string;
  /** 目标仓库尚无 `.cartex/system.yaml` 时为 true，供画布展示冷启动引导态。 */
  uninitialized?: boolean;
  system: System;
  nodes: CartexNode[];
  edges: CartexEdge[];
  milestones: MilestoneProgress[];
  notes: Note[];
  alignment: AlignmentReport;
  reality?: RealityGraph;
  /** `.cartex/.runtime/reality.json` 最近一次扫描落盘时间（ISO 8601），未扫描时省略。 */
  realityUpdatedAt?: string;
  reconcile?: ReconcileResult;
  coverage: Record<NodeId, CoverageMatrix>;
  proposals: Proposal[];
  layout: LayoutData;
  issues: Issue[];
  focusRequest?: FocusRequest;
  /** 当前工作区 Git HEAD SHA（40 位），非 Git 仓库时省略。 */
  headSha?: string;
  /** 源码已变更但因大仓阈值未自动重扫时为 true，供画布提示按需重扫。 */
  realityStale?: boolean;
  /** 当前是否存在个人覆盖布局 `.cartex/.runtime/ui-state.json`。 */
  hasPersonalLayoutOverride?: boolean;
  /** 当前可用的工作区候选列表（来自 roots/list 与 known-workspaces.json），供画布一键切换。 */
  availableWorkspaces?: WorkspaceOption[];
  /** 当前工作区是否已由用户在画布手动锁定（锁定后免疫外部 active-workspace.json 与 roots 自动跳转）。 */
  workspacePinned?: boolean;
}

/** AI 可调用的 8 个 MCP 工具的纯类型 RPC 协议。 */
export interface McpModelToolProtocol {
  cartex_overview: {
    input: {
      milestone?: string;
      maturity?: Maturity;
      axis?: string;
      parent?: NodeId;
      expandAll?: boolean;
    };
    output: {
      system: System;
      compact: boolean;
      totalNodes: number;
      nodes: {
        id: NodeId;
        kind: CartexNode["kind"];
        name: string;
        maturity?: Maturity;
        parent?: NodeId;
        axes?: Record<string, string>;
        reviewed: boolean;
        childCount?: number;
        subtreeSummary?: {
          total: number;
          byMaturity: Partial<Record<Maturity, number>>;
          staleCount: number;
          misalignedCount: number;
          blockedCount: number;
        };
      }[];
      alignment: { misalignedCount: number; shouldBeStale: NodeId[]; misalignedDraft: NodeId[] };
      milestones: MilestoneProgress[];
      pendingProposals: number;
      appliedProposals: number;
      openNotes: number;
      reconcileSummary?: { counts: ReconcileResult["counts"]; ownedRatio: number; blockedFromVerified: NodeId[] };
    };
  };
  cartex_slice: {
    input: { nodeId: NodeId };
    output: { slice: ContextSlice; relatedProposals: { id: string; zone: ProposalZone; status: ProposalStatus; reason: string }[] };
  };
  cartex_impact: {
    input: { target: string };
    output: ImpactResult;
  };
  cartex_propose: {
    input: { reason: string; ops: ProposalOp[]; baseHashes?: Record<string, string> };
    output: ProposeResult;
  };
  cartex_note: {
    input: { action: "create" | "reply" | "address"; id?: string; target?: NoteTarget; title?: string; body?: string };
    output: { note: Note };
  };
  cartex_verify: {
    input: { nodeId?: NodeId };
    output: VerifyRunResult;
  };
  cartex_canvas: {
    input: { focus?: NodeId; mode?: CanvasMode };
    output: {
      focus: NodeId | null;
      mode: CanvasMode;
      version: number;
      nodeCount?: number;
      edgeCount?: number;
      pendingProposals?: number;
      state?: CanvasState;
      /** 非 MCP-App 宿主降级时返回的本地只读 Web 画布 URL（绝不含 writeToken）。 */
      webUrl?: string;
      /** 当提供 webUrl 时标明该链接是否为只读模式。 */
      readOnly?: boolean;
    };
  };
  cartex_infer: {
    input: {
      action: "prepare" | "apply";
      repoRoot?: string;
      refinement?: InferRefinement;
      force?: boolean;
    };
    output:
      | {
          action: "prepare";
          repoRoot: string;
          hasProtectedCartex: boolean;
          protectedReasons?: string[];
          task: InferTask;
          message: string;
        }
      | {
          action: "apply";
          repoRoot: string;
          result: InferResult;
          reality: { totalFiles: number; unownedFiles: number; dependencyCount: number };
          message: string;
        };
  };
}

/** 仅画布可调用的 11 个 MCP 工具的纯类型 RPC 协议（_meta.ui.visibility: ["app"]）。 */
export interface McpAppToolProtocol {
  cartex_app_get_state: {
    input: { sinceVersion?: number; switchRepoRoot?: string; pinWorkspace?: boolean };
    output: { changed: false; version: number } | { changed: true; version: number; state: CanvasState };
  };
  cartex_app_review_proposal: {
    input: { proposalId: string; decision: ProposalDecision; opIndices?: number[]; comment?: string; force?: boolean };
    output: ReviewProposalResult;
  };
  cartex_app_set_maturity: {
    input: { nodeId: NodeId; action: "lock" | "unlock" | "deprecate" | "confirm_no_impact" };
    output: SetMaturityResult;
  };
  cartex_app_confirm_criterion: {
    input: { nodeId: NodeId; criterionId: string; confirmed: boolean };
    output: { nodeId: NodeId; criterionId: string; confirmed: boolean };
  };
  cartex_app_update_note: {
    input: { action: "create" | "reply" | "close" | "wontfix" | "reopen"; id?: string; target?: NoteTarget; title?: string; body?: string };
    output: { note: Note };
  };
  cartex_app_save_layout: {
    input: { layout?: LayoutData; scope?: LayoutSaveScope; resetPersonal?: boolean };
    output: { version: number; layout: LayoutData; scope: LayoutSaveScope; hasPersonalLayoutOverride: boolean };
  };
  cartex_app_mark_reviewed: {
    input: { entityKind: "node" | "edge"; id: string; reviewed: boolean };
    output: { entityKind: "node" | "edge"; id: string; reviewed: boolean };
  };
  cartex_app_list_history: {
    input: { limit?: number };
    output: HistoryListResult;
  };
  cartex_app_get_snapshot: {
    input: { sha: string; prevSha?: string };
    output: HistorySnapshotResult;
  };
  cartex_app_refresh_reality: {
    input: Record<string, never>;
    output: {
      version: number;
      realityUpdatedAt: string;
      totalFiles: number;
      unownedFiles: number;
      dependencyCount: number;
      durationMs: number;
    };
  };
  cartex_app_verify: {
    input: { nodeId?: NodeId };
    output: VerifyRunResult;
  };
}
