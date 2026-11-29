// packages/mcp 的工具入参校验 schema 与对外返回类型。
import { z } from "zod";
import {
  LocalIdSchema,
  NodeIdSchema,
  NoteTargetSchema,
  type CanvasState,
  type CoverageMatrix,
  type ImpactResult,
  type MilestoneProgress,
  type Maturity,
  type NodeId,
  type Proposal,
  type ProposalDecision,
  type ProposalOp,
  type ProposalStatus,
  type ProposalZone,
  type ReconcileResult,
  type VerifyNodeOutcome,
} from "@cartex/core";

export type {
  CanvasState,
  CoverageMatrix,
  ImpactResult,
  Maturity,
  MilestoneProgress,
  NodeId,
  Proposal,
  ProposalDecision,
  ProposalOp,
  ProposalStatus,
  ProposalZone,
  ReconcileResult,
  VerifyNodeOutcome,
};

export const ProposalOpSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("create_node"), node: z.record(z.string(), z.unknown()) }),
  z.object({ op: z.literal("update_node"), id: NodeIdSchema, patch: z.record(z.string(), z.unknown()) }),
  z.object({ op: z.literal("delete_node"), id: NodeIdSchema }),
  z.object({ op: z.literal("create_edge"), edge: z.record(z.string(), z.unknown()) }),
  z.object({ op: z.literal("update_edge"), id: z.string().min(1), patch: z.record(z.string(), z.unknown()) }),
  z.object({ op: z.literal("delete_edge"), id: z.string().min(1) }),
  z.object({ op: z.literal("update_system"), patch: z.record(z.string(), z.unknown()) }),
  z.object({ op: z.literal("write_contract"), path: z.string().min(1), content: z.string() }),
]);

export const ProposeInputSchema = z.object({
  reason: z.string().min(1, "提议必须说明理由"),
  ops: z.array(ProposalOpSchema).min(1, "提议至少包含一条操作"),
  baseHashes: z.record(z.string(), z.string()).optional(),
});

export const ModelNoteInputSchema = z.object({
  action: z.enum(["create", "reply", "address"]),
  id: LocalIdSchema.optional(),
  target: NoteTargetSchema.optional(),
  title: z.string().min(1).optional(),
  body: z.string().min(1).optional(),
});

export const AppNoteInputSchema = z.object({
  action: z.enum(["create", "reply", "close", "wontfix", "reopen"]),
  id: LocalIdSchema.optional(),
  target: NoteTargetSchema.optional(),
  title: z.string().min(1).optional(),
  body: z.string().min(1).optional(),
});

export const ReviewProposalInputSchema = z.object({
  proposalId: z.string().min(1),
  decision: z.enum(["approve", "approve_partial", "reject", "revert"]),
  opIndices: z.array(z.number().int().nonnegative()).optional(),
  comment: z.string().optional(),
  force: z.boolean().optional(),
});

export const SetMaturityInputSchema = z.object({
  nodeId: NodeIdSchema,
  action: z.enum(["lock", "unlock", "deprecate", "confirm_no_impact"]),
});

export const ConfirmCriterionInputSchema = z.object({
  nodeId: NodeIdSchema,
  criterionId: LocalIdSchema,
  confirmed: z.boolean(),
});

export const MarkReviewedInputSchema = z.object({
  entityKind: z.enum(["node", "edge"]),
  id: z.string().min(1),
  reviewed: z.boolean(),
});

export interface CartexServerOptions {
  /** `.cartex/` 目录路径，或仓库根目录路径（会自动识别）。 */
  cartexDir: string;
  /** 仓库根目录；省略时取 `cartexDir` 的父目录。 */
  repoRoot?: string;
  /** 可选自定义画布 HTML 路径（高于默认 `packages/canvas/dist/canvas.html`）。 */
  canvasHtmlPath?: string;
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
