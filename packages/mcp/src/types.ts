// packages/mcp 的工具入参校验 schema；跨包共享的结果与协议类型统一从 @cartex/core 导入（AGENTS.md）。
import { z } from "zod";
import {
  LocalIdSchema,
  NodeIdSchema,
  NoteTargetSchema,
  type AppToolsMode,
  type CanvasMode,
  type CanvasState,
  type CoverageMatrix,
  type FocusRequest,
  type ImpactResult,
  type Maturity,
  type McpAppToolProtocol,
  type McpModelToolProtocol,
  type MilestoneProgress,
  type NodeId,
  type Proposal,
  type ProposalDecision,
  type ProposalOp,
  type ProposalStatus,
  type ProposalZone,
  type ProposeResult,
  type ReconcileResult,
  type ReviewProposalResult,
  type SetMaturityResult,
  type VerifyNodeOutcome,
  type VerifyRunResult,
  type WebCanvasClientConfig,
} from "@cartex/core";

export type {
  AppToolsMode,
  CanvasMode,
  CanvasState,
  CoverageMatrix,
  FocusRequest,
  ImpactResult,
  Maturity,
  McpAppToolProtocol,
  McpModelToolProtocol,
  MilestoneProgress,
  NodeId,
  Proposal,
  ProposalDecision,
  ProposalOp,
  ProposalStatus,
  ProposalZone,
  ProposeResult,
  ReconcileResult,
  ReviewProposalResult,
  SetMaturityResult,
  VerifyNodeOutcome,
  VerifyRunResult,
  WebCanvasClientConfig,
};

export const PROPOSAL_ID_PATTERN = /^prop-[a-z0-9-]+$/;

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
  proposalId: z.string().regex(PROPOSAL_ID_PATTERN, "proposalId 格式无效"),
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
  /** 可选自定义画布 HTML 路径（高于默认随包路径）。 */
  canvasHtmlPath?: string;
  /** 是否在客户端完成 initialize 后通过 MCP `roots/list` 与 `roots/list_changed` 动态发现和切换工作区。 */
  allowDynamicRoots?: boolean;
  /** 可选活跃工作区指针文件路径（由 Antigravity Hooks 写入，供不支持 `roots/list` 的宿主动态发现工作区）。 */
  activeWorkspaceFile?: string;
  /** 跨宿主人权工具（cartex_app_*）注册策略：默认 "auto"（Fail-Closed，仅识别 MCP Apps UI 能力时解锁）。 */
  appToolsMode?: AppToolsMode;
  /** 非 MCP-App 宿主调用 cartex_canvas 时是否惰性拉起本地只读 Web 画布（默认 true；HTTP MCP 强制 false）。 */
  webCanvasFallback?: boolean;
  /** 非 MCP-App 宿主调用 cartex_canvas 时是否由服务端直接打开本机浏览器（不向模型回传 writeToken；默认 false）。 */
  openBrowserOnCanvas?: boolean;
  /** 可选复用的 CartexRuntime 实例（供 Streamable HTTP 多会话池共享状态）。 */
  runtime?: unknown;
}
