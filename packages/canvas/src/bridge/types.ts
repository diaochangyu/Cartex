// HostBridge 抽象：同时支持 Antigravity MCP App、本地 Web 预览、Orca 原生插件与离线测试。
import type {
  CanvasMode,
  CanvasState,
  LayoutData,
  LayoutSaveScope,
  McpAppToolProtocol,
  NodeId,
  ProjectWorktreeOverlayResult,
} from "@cartex/core";
import type { APP_TOOL_NAMES } from "@cartex/mcp";

export type AppToolName = (typeof APP_TOOL_NAMES)[number] | keyof McpAppToolProtocol;

export type AppGetStateOutput = McpAppToolProtocol["cartex_app_get_state"]["output"];
export type AppReviewProposalInput = McpAppToolProtocol["cartex_app_review_proposal"]["input"];
export type AppReviewProposalOutput = McpAppToolProtocol["cartex_app_review_proposal"]["output"];
export type AppSetMaturityInput = McpAppToolProtocol["cartex_app_set_maturity"]["input"];
export type AppSetMaturityOutput = McpAppToolProtocol["cartex_app_set_maturity"]["output"];
export type AppConfirmCriterionInput = McpAppToolProtocol["cartex_app_confirm_criterion"]["input"];
export type AppConfirmCriterionOutput = McpAppToolProtocol["cartex_app_confirm_criterion"]["output"];
export type AppUpdateNoteInput = McpAppToolProtocol["cartex_app_update_note"]["input"];
export type AppUpdateNoteOutput = McpAppToolProtocol["cartex_app_update_note"]["output"];
export type AppSaveLayoutInput = McpAppToolProtocol["cartex_app_save_layout"]["input"];
export type AppSaveLayoutOutput = McpAppToolProtocol["cartex_app_save_layout"]["output"];
export type AppMarkReviewedInput = McpAppToolProtocol["cartex_app_mark_reviewed"]["input"];
export type AppMarkReviewedOutput = McpAppToolProtocol["cartex_app_mark_reviewed"]["output"];
export type AppListHistoryOutput = McpAppToolProtocol["cartex_app_list_history"]["output"];
export type AppGetSnapshotOutput = McpAppToolProtocol["cartex_app_get_snapshot"]["output"];
export type AppGetHistoryAtlasOutput = McpAppToolProtocol["cartex_app_get_history_atlas"]["output"];
export type AppGetContractDiffInput = McpAppToolProtocol["cartex_app_get_contract_diff"]["input"];
export type AppGetContractDiffOutput = McpAppToolProtocol["cartex_app_get_contract_diff"]["output"];
export type AppGetWorktreeOverlayOutput = McpAppToolProtocol["cartex_app_get_worktree_overlay"]["output"];
export type AppRefreshRealityOutput = McpAppToolProtocol["cartex_app_refresh_reality"]["output"];
export type AppVerifyOutput = McpAppToolProtocol["cartex_app_verify"]["output"];
export type AppCheckUpdateOutput = McpAppToolProtocol["cartex_app_check_update"]["output"];
export type AppUpgradeOutput = McpAppToolProtocol["cartex_app_upgrade"]["output"];

export interface OrcaAgentStateEntry {
  state: "working" | "blocked" | "waiting" | "done";
  agentName?: string;
  terminalId?: string;
}

export interface OrcaHostContext {
  workspaceId: string | null;
  workspaceName?: string;
  workspacePath?: string;
  branch?: string;
  hostId: string | null;
  isRemote: boolean;
  hubUrl?: string;
  hubConfigured: boolean;
  localCliFound: boolean;
  localServerUrl?: string;
  workspacePinned: boolean;
  agentStates: Record<string, OrcaAgentStateEntry>;
}

export type OrcaBridgeErrorCode =
  | "remote_hub_unconfigured"
  | "local_cli_missing"
  | "backend_unreachable"
  | "unauthorized"
  | "tool_error";

export interface OrcaBridgeErrorDetails {
  code?: OrcaBridgeErrorCode;
  hostId?: string;
  workspacePath?: string;
}

export class OrcaBridgeError extends Error {
  readonly code?: OrcaBridgeErrorCode;
  readonly hostId?: string;
  readonly workspacePath?: string;

  constructor(message: string, details: OrcaBridgeErrorDetails = {}) {
    super(message);
    this.name = "OrcaBridgeError";
    if (details.code !== undefined) this.code = details.code;
    if (details.hostId !== undefined) this.hostId = details.hostId;
    if (details.workspacePath !== undefined) this.workspacePath = details.workspacePath;
  }
}

export interface OrcaAgentStatusChangedEvent {
  agentStates: Record<string, OrcaAgentStateEntry>;
  workspacePath?: string;
}

export interface OrcaOverlayInvalidatedEvent {
  reason: "workspace.created" | "workspace.removed" | "workspace.changed" | "agent.done";
}

export interface OrcaConfigureRemoteHubInput {
  hostId: string;
  hubUrl: string;
  token?: string;
  basicAuthUser?: string;
  basicAuthPass?: string;
  clear?: boolean;
}

export interface OrcaConfigureRemoteHubOutput {
  ok: boolean;
  error?: string;
  hubUrl?: string;
}

export interface OrcaTestRemoteHubInput {
  hostId: string;
  hubUrl: string;
  token?: string;
  basicAuthUser?: string;
  basicAuthPass?: string;
}

export interface OrcaTestRemoteHubOutput {
  ok: boolean;
  version?: string;
  error?: string;
}

export interface OrcaFocusWorkspaceOutput {
  ok: boolean;
  switched: boolean;
  error?: string;
}

export interface HostCapabilities {
  message: boolean;
  updateModelContext: boolean;
}

export interface HostBridge {
  readonly mode: "mcp-app" | "web" | "orca" | "mock";
  readonly kind?: "mcp" | "web" | "orca";
  /** Web 只读链接（readToken）时为 true，UI 禁用全部治理写按钮。 */
  readonly readOnly?: boolean;
  connect(): Promise<void>;
  disconnect?(): void;
  getCapabilities?(): HostCapabilities;
  /** 当 SSE 实时推送通道处于活跃状态时返回 true，供 UI 跳过冗余 2s 轮询。 */
  isPushConnected?(): boolean;
  /** 订阅桥接层发出的非错误提示（如 Web 模式剪贴板复制成功 Toast）。 */
  onNotice?(cb: (message: string) => void): () => void;
  getState(sinceVersion?: number): Promise<AppGetStateOutput>;
  /** 显式切换画布绑定的目标工作区根目录。 */
  switchWorkspace?(repoRoot: string): Promise<AppGetStateOutput>;
  /** 锁定或解锁当前工作区（锁定后免疫后台项目自动跳转）。 */
  setWorkspacePinned?(pinned: boolean): Promise<AppGetStateOutput>;
  /** 强制刷新 Hub 工作区扫描缓存并重新拉取状态。 */
  refreshWorkspaces?(): Promise<AppGetStateOutput>;
  /** 拉取项目级多 Worktree 并发活动叠加层与冲突雷达快照（按需惰性拉取）。 */
  getWorktreeOverlay?(force?: boolean): Promise<ProjectWorktreeOverlayResult>;
  reviewProposal(input: AppReviewProposalInput): Promise<AppReviewProposalOutput>;
  setMaturity(input: AppSetMaturityInput): Promise<AppSetMaturityOutput>;
  confirmCriterion(input: AppConfirmCriterionInput): Promise<AppConfirmCriterionOutput>;
  updateNote(input: AppUpdateNoteInput): Promise<AppUpdateNoteOutput>;
  saveLayout(layout: LayoutData, scope?: LayoutSaveScope, resetPersonal?: boolean): Promise<AppSaveLayoutOutput>;
  markReviewed(input: AppMarkReviewedInput): Promise<AppMarkReviewedOutput>;
  listHistory?(limit?: number, offset?: number): Promise<AppListHistoryOutput>;
  getHistorySnapshot?(sha: string, prevSha?: string): Promise<AppGetSnapshotOutput>;
  getHistoryAtlas?(limit?: number, offset?: number): Promise<AppGetHistoryAtlasOutput>;
  getContractDiff?(input: AppGetContractDiffInput): Promise<AppGetContractDiffOutput>;
  refreshReality?(): Promise<AppRefreshRealityOutput>;
  verify?(nodeId?: NodeId): Promise<AppVerifyOutput>;
  checkUpdate?(force?: boolean): Promise<AppCheckUpdateOutput>;
  upgrade?(version?: string): Promise<AppUpgradeOutput>;
  updateModelContext(text: string, resourceUri?: string): Promise<void>;
  sendMessage(text: string, target?: "current" | "new"): Promise<void>;
  openFile(filePath: string): Promise<void>;
  openLink?(url: string): Promise<void>;
  onFocus(cb: (focus: NodeId | null, mode?: CanvasMode) => void): () => void;
  onStatePush(cb: (state: CanvasState) => void): () => void;
  // Orca 原生插件扩展能力
  getOrcaContext?(): Promise<OrcaHostContext>;
  configureRemoteHub?(input: OrcaConfigureRemoteHubInput): Promise<OrcaConfigureRemoteHubOutput>;
  testRemoteHub?(input: OrcaTestRemoteHubInput): Promise<OrcaTestRemoteHubOutput>;
  focusWorkspace?(repoRoot: string): Promise<OrcaFocusWorkspaceOutput>;
  onOrcaContextChange?(cb: (ctx: OrcaHostContext) => void): () => void;
  onOrcaAgentStatus?(cb: (ev: OrcaAgentStatusChangedEvent) => void): () => void;
  onOverlayInvalidated?(cb: (ev: OrcaOverlayInvalidatedEvent) => void): () => void;
  onThemeChange?(cb: (colorScheme: "light" | "dark") => void): () => void;
}
