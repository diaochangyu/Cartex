// MCP Server、Canvas 与 agy-plugin 共享的跨包数据结构（提议、画布状态、布局、验真结果与工具 RPC 协议）。
import type { AlignmentReport } from "./alignment.ts";
import type { ImpactResult } from "./impact.ts";
import type { InferRefinement, InferResult, InferTask } from "./infer-eval.ts";
import type { Issue } from "./issues.ts";
import type { CoverageMatrix, RealityGraph } from "./reality.ts";
import type { ReconcileResult } from "./reconcile.ts";
import type { CartexEdge, CartexNode, Maturity, NodeId, Note, NoteTarget, System } from "./schema.ts";
import type { ContextSlice } from "./slice.ts";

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
}

/** AI 可调用的 8 个 MCP 工具的纯类型 RPC 协议。 */
export interface McpModelToolProtocol {
  cartex_overview: {
    input: { milestone?: string; maturity?: Maturity; axis?: string };
    output: {
      system: System;
      nodes: { id: NodeId; kind: CartexNode["kind"]; name: string; maturity?: Maturity; axes?: Record<string, string>; reviewed: boolean }[];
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

/** 仅画布可调用的 7 个 MCP 工具的纯类型 RPC 协议（_meta.ui.visibility: ["app"]）。 */
export interface McpAppToolProtocol {
  cartex_app_get_state: {
    input: { sinceVersion?: number };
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
    input: { layout: LayoutData };
    output: { version: number; layout: LayoutData };
  };
  cartex_app_mark_reviewed: {
    input: { entityKind: "node" | "edge"; id: string; reviewed: boolean };
    output: { entityKind: "node" | "edge"; id: string; reviewed: boolean };
  };
}
