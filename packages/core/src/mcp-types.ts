// MCP Server、Canvas 与 agy-plugin 共享的跨包数据结构（提议、画布状态、布局与验真结果）。
import type { AlignmentReport } from "./alignment.ts";
import type { Issue } from "./issues.ts";
import type { CoverageMatrix, RealityGraph } from "./reality.ts";
import type { ReconcileResult } from "./reconcile.ts";
import type { CartexEdge, CartexNode, Maturity, NodeId, Note, System } from "./schema.ts";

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

/** 画布轮询获取的完整状态快照（ADR-0009）。 */
export interface CanvasState {
  version: number;
  system: System;
  nodes: CartexNode[];
  edges: CartexEdge[];
  milestones: MilestoneProgress[];
  notes: Note[];
  alignment: AlignmentReport;
  reality?: RealityGraph;
  reconcile?: ReconcileResult;
  coverage: Record<NodeId, CoverageMatrix>;
  proposals: Proposal[];
  layout: LayoutData;
  issues: Issue[];
}
