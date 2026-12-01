// HostAdapter SPI 与宿主无关的 Canonical Hook IR 定义（ADR-0020）。
// 显式以 import type 引用 @cartex/mcp、@cartex/canvas 与 @modelcontextprotocol/ext-apps，
// 使 hosts--depends--mcp / canvas / agy-host 在静态探针中落地，同时保持零运行时冗余与零依赖 @cartex/core。
import type { CANVAS_BUNDLE_REL_PATH } from "@cartex/canvas";
import type { APP_TOOL_NAMES, CartexServerOptions, MODEL_TOOL_NAMES } from "@cartex/mcp";
import type { McpUiHostContext } from "@modelcontextprotocol/ext-apps";

export type CartexCanvasBundlePathRef = typeof CANVAS_BUNDLE_REL_PATH;
export type CartexModelToolName = (typeof MODEL_TOOL_NAMES)[number];
export type CartexAppToolName = (typeof APP_TOOL_NAMES)[number];
export type CartexMcpServerConfigRef = CartexServerOptions;
export type AgentHostUiContextRef = McpUiHostContext;

/** 内置支持的 7 大 AI 编码宿主标识。 */
export type HostId = "antigravity" | "claude-code" | "cursor" | "codex" | "vscode" | "orca" | "chatgpt";

/** `cartex setup --target` 支持的目标集合。 */
export type HostSetupTarget = "project" | "claude" | "cursor" | "codex" | "vscode" | "orca" | "chatgpt" | "all";

/** 宿主无关的规范 Hook 事件枚举（Canonical Hook IR）。 */
export type CanonicalHookEvent = "session_start" | "before_tool" | "after_turn" | "stop";

/** 宿主无关的规范 Hook 输入负载。 */
export interface CanonicalHookInput {
  event: CanonicalHookEvent;
  hostId: HostId;
  /** 是否允许该宿主写入全局活跃工作区指针文件（ADR-0019 / ADR-0020）。 */
  allowWorkspacePointer: boolean;
  cwd?: string;
  workspacePaths?: string[];
  conversationId?: string;
  transcriptPath?: string;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  /** Stop 事件防死循环标记：为 true 时必须立即放行。 */
  continuationActive?: boolean;
}

/** 宿主无关的规范 Hook 决策结果（分离面向模型的上下文注入与面向用户的内联提醒）。 */
export interface CanonicalHookDecision {
  action: "allow" | "deny" | "ask" | "continue";
  reason?: string;
  /** 注入给模型的紧凑架构上下文（SessionStart）。 */
  modelContext?: string;
  /** 仅面向用户展示的零额外轮次内联提醒（Antigravity PostInvocation `metadata.user_markdown`）。 */
  userNoticeMarkdown?: string;
}

export interface HostSetupFileChange {
  relPath: string;
  action: "create" | "update" | "unchanged";
}

export interface HostSetupResult {
  repoRoot: string;
  target: HostSetupTarget;
  scope?: "project" | "global";
  dryRun: boolean;
  files: HostSetupFileChange[];
  notes: string[];
}

export interface HostSetupContext {
  repoRoot: string;
  /** 仅在 scope === "global" 时指向目标用户主目录（支持测试注入临时目录）。 */
  homeDir?: string;
  dryRun: boolean;
  record(relPath: string, action: "create" | "update" | "unchanged"): void;
  addNote(note: string): void;
}

export interface PluginValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

export interface HostHookFacet {
  /** 是否允许在未设置 CARTEX_DATA_DIR 时向全局 `~/.cache/cartex/active-workspace.json` 写工作区指针。 */
  readonly supportsWorkspacePointer: boolean;
  /** 根据 stdin 原始 JSON 对象自动探测是否属于当前宿主协议。 */
  matchesPayload(raw: Record<string, unknown>): boolean;
  /** 将宿主原始输入归一化为 CanonicalHookInput。 */
  parseHookInput(eventArg: string | undefined, raw: Record<string, unknown>): CanonicalHookInput;
  /** 将 CanonicalHookDecision 序列化为宿主原生输出 JSON 对象。 */
  formatHookOutput(event: CanonicalHookEvent, decision: CanonicalHookDecision): Record<string, unknown>;
}

export interface HostSetupFacet {
  /** 幂等生成项目级接入配置（严禁向目标仓写入 .js/.ts/.mjs 源码文件）。 */
  applyProjectSetup(ctx: HostSetupContext): void;
  /** 可选：幂等生成用户级全局配置（覆盖本机全部项目与 worktree，仅在显式 --global 时调用）。 */
  applyGlobalSetup?(ctx: HostSetupContext): void;
}

export interface HostBundleFacet {
  /** 原生插件构建输出目录（相对 packages/hosts/）。 */
  readonly bundleRelDir: string;
  /** 校验构建后的原生插件目录完整性。 */
  validateBundle(bundleDir: string): PluginValidationResult;
}

/**
 * 多宿主扩展 SPI（对称于 @cartex/probes 的 LanguageProbe SPI，ADR-0020）。
 * 新增 AI 编码宿主仅需实现此接口并注册，零改动核心治理策略。
 */
export interface HostAdapter {
  readonly id: HostId;
  readonly aliases?: readonly string[];
  readonly displayName: string;
  readonly supportsMcpApps: boolean;
  readonly hooks?: HostHookFacet;
  readonly setup?: HostSetupFacet;
  readonly bundle?: HostBundleFacet;
}

/** 轻量意图图节点摘要（供 Hook 零 @cartex/core 依赖读取）。 */
export interface HookInterfaceSummary {
  id: string;
  level: string;
  contract?: string;
  summary: string;
}

export interface HookNodeSummary {
  id: string;
  kind: "module" | "data" | "external" | "spike";
  name: string;
  maturity?: "draft" | "locked" | "verified" | "stale" | "deprecated";
  paths: string[];
  interfaces: HookInterfaceSummary[];
}

export interface HookEdgeSummary {
  id: string;
  from: string;
  kind: string;
  to: string;
  uses: string[];
  aligned: Record<string, string>;
}

export interface HookProposalOp {
  op: string;
  id?: string;
  path?: string;
  patch?: Record<string, unknown>;
  node?: { id?: string; paths?: string[] };
  edge?: { id?: string; from?: string; kind?: string; to?: string };
}

export interface HookProposalSummary {
  id: string;
  zone: "draft" | "locked";
  status: string;
  reason: string;
  ops: HookProposalOp[];
}

export interface PendingLockedTarget {
  nodeId: string;
  maturity: string;
  proposalIds: string[];
  paths: string[];
}

export interface PendingLockedGate {
  targets: PendingLockedTarget[];
  systemProposalIds: string[];
}

export interface CartexHookSnapshot {
  cartexDir: string;
  repoRoot: string;
  systemName: string;
  systemSummary: string;
  rulesCount: number;
  principlesCount: number;
  nodes: Map<string, HookNodeSummary>;
  edges: HookEdgeSummary[];
  proposals: HookProposalSummary[];
}

/** 将 CLI 事件参数或宿主事件名归一化为 CanonicalHookEvent。 */
export function normalizeCanonicalEvent(raw?: string): CanonicalHookEvent {
  const key = (raw ?? "").trim().toLowerCase().replace(/[-_]/g, "");
  if (key === "sessionstart") return "session_start";
  if (key === "pretooluse" || key === "beforetool") return "before_tool";
  if (key === "postinvocation" || key === "afterturn") return "after_turn";
  if (key === "stop") return "stop";
  throw new Error(`不支持的 Hook 事件类型：${raw ?? "(empty)"}`);
}
