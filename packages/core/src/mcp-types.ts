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

export interface HistoryCommitStats {
  addedNodes: number;
  removedNodes: number;
  modifiedNodes: number;
  addedEdges: number;
  removedEdges: number;
  modifiedEdges: number;
  contractChanges: number;
  rulesChanged: boolean;
  maturityTransitions: number;
}

export interface HistoryCommitSummary extends HistoryCommit {
  /** 截断后的提交正文（≤ 2 KiB），用于解释架构变更的「Why」。 */
  commitBody?: string;
  /** 指向该提交的 Git Tag 列表（如 v0.1.0）。 */
  tags: string[];
  /** 同提交触及的 `docs/adr/*.md` 相对路径列表。 */
  touchedAdrs: string[];
  /** 相对上一架构帧的轻量变更统计，驱动热力时间轨与关键帧过滤。 */
  stats: HistoryCommitStats;
  /** 是否属于关键架构演进帧（模块增删、契约/规则变更或成熟度跃迁）。 */
  isMilestoneFrame: boolean;
  /** 本帧被新增、修改、删除或连线波及的节点 ID 列表（供单模块考古过滤）。 */
  touchedNodeIds: NodeId[];
}

export interface HistoryUnionNode {
  id: NodeId;
  kind: CartexNode["kind"];
  name: string;
  /** 末次存活帧的父容器 ID（仅 module 有效，布局阶段会再做环检测）。 */
  parent?: NodeId;
  axes?: Record<string, string>;
}

export interface HistoryUnionEdge {
  id: string;
  from: NodeId;
  to: NodeId;
  kind: CartexEdge["kind"];
}

export interface HistoryAtlasResult {
  /** 最新在前的架构提交摘要列表（支持 offset 分页）。 */
  commits: HistoryCommitSummary[];
  /** 窗口内出现过的全部节点并集（供前端构造 Canonical Super-Graph 统一坐标系）。 */
  unionNodes: HistoryUnionNode[];
  /** 窗口内出现过的全部依赖边并集。 */
  unionEdges: HistoryUnionEdge[];
  /** 是否还有更早的架构提交可供分页加载。 */
  hasMore: boolean;
  /** 本次窗口扫描的提交总数。 */
  totalScanned: number;
  /** 本窗口最老一帧的前驱架构提交 SHA（供边界 Diff 计算）。 */
  oldestPrevSha?: string;
  /** 当前仓库为浅克隆且已触及浅克隆边界时为 true。 */
  shallowBoundary?: boolean;
  headSha?: string;
  /** 当前工作区存在未提交 `.cartex/` 改动时为 true（可作为 WORKING 端点参与 A⇄B 对比）。 */
  hasWorkingChanges?: boolean;
  warning?: string;
}

export interface ContractTextDiffResult {
  path: string;
  fromSha: string | null;
  toSha: string;
  unifiedDiff: string;
  addedLines: number;
  removedLines: number;
  truncated: boolean;
  reason?: "too-large" | "binary" | "line-limit" | "missing";
}

export type CartexHistoryAction = "list" | "diff" | "node_timeline" | "snapshot";

export type HistorySnapshotResult =
  | {
      ok: true;
      commit: HistoryCommit;
      prevSha: string | null;
      state: CanvasState;
      /** 相对前驱提交的图级 Diff；触及浅克隆裁剪边界且无法读取父提交时省略。 */
      diff?: IntentGraphDiff;
      /** 本帧（或 A→B 区间）中被移除的节点在删除前的完整快照，供画布渲染可点击的 Ghost 幽灵卡片。 */
      removedNodes?: CartexNode[];
      /** 本提交截断正文与关联 ADR，便于在 Inspector 中追溯「Why」。 */
      commitBody?: string;
      touchedAdrs?: string[];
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
  /** 所属项目分组（如 Orca `workspaces/<project>/<worktree>` 时为 `<project>`，同名主仓亦归入同组）。 */
  group?: string;
  /** 是否为该分组的主仓库（非 worktree 派生分支）。 */
  isMainRepo?: boolean;
  /** 当前 Git 分支名（或 detached HEAD 时的 `@<7位短哈希>`）。 */
  branch?: string;
  /** 工作区最近活跃时间（毫秒，基于 `gitdir/index` mtime 轻量读取）。 */
  lastModifiedMs?: number;
}

/** 自动识别的 Cartex 本机部署形态。 */
export type InstallMode = "npm-global" | "agy-plugin" | "claude-plugin" | "source-dev" | "unknown";

/** 本机部署环境体检与升级能力报告。 */
export interface InstallEnvironmentInfo {
  mode: InstallMode;
  entryPath: string;
  realEntryPath: string;
  npmPrefix?: string;
  writable: boolean;
  systemdUnit?: string;
  canAutoUpgrade: boolean;
  canAutoRestart: boolean;
  reason?: string;
  manualCommand?: string;
}

/** 只读版本检测结果（支持 12h 磁盘缓存与离线静默降级）。 */
export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseUrl?: string;
  releaseNotes?: string;
  checkedAt: string;
  cached?: boolean;
  offline?: boolean;
  disabled?: boolean;
  environment: InstallEnvironmentInfo;
}

/** 一键安全升级结果。 */
export interface UpgradeResult {
  ok: boolean;
  previousVersion: string;
  targetVersion?: string;
  willRestart: boolean;
  message: string;
  manualCommand?: string;
  error?: string;
  environment: InstallEnvironmentInfo;
}

/** 某个 worktree 触及模块公开入口或契约文件的明细（供接口级冲突雷达使用）。 */
export interface WorktreeContractTouch {
  nodeId: NodeId;
  /** 命中的具体接口 ID（当变更文件命中 `interfaces[].contract` 时填入）。 */
  interfaceIds: string[];
  /** 变更文件是否命中模块的 `public` 公开入口源码。 */
  touchedPublic: boolean;
}

/** 同项目下单个并发 worktree 的轻量变更活动快照（只读，不落盘）。 */
export interface WorktreeActivityItem {
  repoRoot: string;
  name: string;
  branch?: string;
  isMainRepo?: boolean;
  initialized: boolean;
  headSha?: string;
  /** 相对项目基线的变更文件列表（合并 diff + 工作区未提交改动，最多截断至 500 条）。 */
  changedFiles: string[];
  /** 变更文件映射到当前渲染意图图的模块 ID 列表（合并单认领与认领冲突）。 */
  touchedNodes: NodeId[];
  /** 变更文件命中模块公开入口或契约文件的明细。 */
  touchedContracts: WorktreeContractTouch[];
  dirtyCount: number;
  aheadCount: number;
  lastModifiedMs?: number;
  /** 可选：由 Orca Plugin 客户端侧实时注入的 Agent 运行态，不落盘。 */
  agentState?: "working" | "blocked" | "waiting" | "done";
  agentName?: string;
}

/** 跨 worktree 架构冲突与契约波及预警条目。 */
export interface WorktreeConflictItem {
  kind: "same-module" | "contract-impact";
  severity: "error" | "warning";
  /** same-module：碰撞模块；contract-impact：受波及的下游使用方模块。 */
  nodeId: NodeId;
  /** contract-impact 时的上游提供方模块 ID。 */
  providerNodeId?: NodeId;
  /** 命中具体接口契约时的接口 ID。 */
  interfaceId?: string;
  /** 参与冲突的 worktree repoRoot 列表。 */
  worktrees: string[];
  /** same-module 时精确重叠加改的文件路径（已排除父子 worktree 共享祖先提交）。 */
  overlappingFiles?: string[];
  message: string;
}

/** 项目级多 Worktree 并发叠加层与冲突雷达快照。 */
export interface ProjectWorktreeOverlayResult {
  projectKey: string;
  projectName: string;
  /** 建议作为项目基线的权威工作区路径（主仓 > 当前仓 > 最近活跃已建图 worktree）。 */
  baselineRepoRoot: string;
  baselineBranch?: string;
  baselineInitialized: boolean;
  /** 当前画布渲染与写入所绑定的实际工作区（始终与 runtime.repoRoot 一致）。 */
  activeRepoRoot: string;
  worktrees: WorktreeActivityItem[];
  conflicts: WorktreeConflictItem[];
  scannedAt: string;
  truncated?: boolean;
}

/** 画布轮询获取的完整状态快照（ADR-0009）。 */
export interface CanvasState {
  version: number;
  /** 当前运行的 Cartex 版本号（单一真相源 `CARTEX_VERSION`）。 */
  cartexVersion?: string;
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
  cartex_history: {
    input: {
      action: CartexHistoryAction;
      limit?: number;
      offset?: number;
      nodeId?: NodeId;
      sha?: string;
      fromSha?: string;
      toSha?: string;
      includeContractDiff?: boolean;
    };
    output: Record<string, unknown>;
  };
}

/** 仅画布可调用的 16 个 MCP 工具的纯类型 RPC 协议（_meta.ui.visibility: ["app"]）。 */
export interface McpAppToolProtocol {
  cartex_app_get_state: {
    input: { sinceVersion?: number; switchRepoRoot?: string; pinWorkspace?: boolean; refreshWorkspaces?: boolean };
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
    input: { limit?: number; offset?: number };
    output: HistoryListResult;
  };
  cartex_app_get_snapshot: {
    input: { sha: string; prevSha?: string };
    output: HistorySnapshotResult;
  };
  cartex_app_get_history_atlas: {
    input: { limit?: number; offset?: number };
    output: HistoryAtlasResult;
  };
  cartex_app_get_contract_diff: {
    input: { path: string; fromSha?: string | null; toSha: string; maxLines?: number };
    output: ContractTextDiffResult;
  };
  cartex_app_get_worktree_overlay: {
    input: { force?: boolean };
    output: ProjectWorktreeOverlayResult;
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
  cartex_app_check_update: {
    input: { force?: boolean };
    output: UpdateCheckResult;
  };
  cartex_app_upgrade: {
    input: { version?: string };
    output: UpgradeResult;
  };
}
