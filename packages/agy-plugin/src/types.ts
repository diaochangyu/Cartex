// @cartex/agy-plugin 的类型定义：显式以 import type 引用 @cartex/mcp、@cartex/canvas 与 @modelcontextprotocol/ext-apps，
// 使 agy-plugin--depends--mcp / canvas / agy-host 在静态分析中落地，同时保持零运行时冗余。
import type { CANVAS_BUNDLE_REL_PATH } from "@cartex/canvas";
import type { APP_TOOL_NAMES, CartexServerOptions, MODEL_TOOL_NAMES } from "@cartex/mcp";
import type { McpUiHostContext } from "@modelcontextprotocol/ext-apps";

export type CartexCanvasBundlePathRef = typeof CANVAS_BUNDLE_REL_PATH;

export type CartexModelToolName = (typeof MODEL_TOOL_NAMES)[number];
export type CartexAppToolName = (typeof APP_TOOL_NAMES)[number];
export type CartexMcpServerConfigRef = CartexServerOptions;
export type AgyHostUiContextRef = McpUiHostContext;

export type HookEventName = "SessionStart" | "PreToolUse" | "PostInvocation" | "Stop";

/** Hook 宿主协议类型：agy（Antigravity camelCase）或 claude（Claude Code snake_case）。 */
export type HookHostKind = "agy" | "claude";

/** Antigravity Hook 公共 stdin 字段（camelCase，见 agy-customizations/docs/hooks.md）。 */
export interface HookCommonInput {
  conversationId?: string;
  workspacePaths?: string[];
  transcriptPath?: string;
  artifactDirectoryPath?: string;
  modelName?: string;
  lastUserInput?: string;
  hookEventName?: string;
  /** Agent 的工作目录（注意不是 Hook 进程自己的 cwd）。 */
  cwd?: string;
}

export interface HookToolCall {
  id?: string;
  name: string;
  args?: Record<string, unknown>;
}

export type SessionStartInput = HookCommonInput;

export interface InjectedSystemMessageStep {
  systemMessage: {
    systemMessage: string;
    metadata?: Record<string, unknown>;
  };
}

export interface SessionStartOutput {
  injectSteps?: InjectedSystemMessageStep[];
}

export interface PreToolUseInput extends HookCommonInput {
  /** Antigravity 官方 protojson 形态。 */
  toolCall?: HookToolCall;
  stepIdx?: number;
  /** 兼容扁平 camelCase 形态。 */
  toolName?: string;
  toolInput?: Record<string, unknown>;
}

export interface PreToolUseOutput {
  decision: "allow" | "deny" | "ask" | "force_ask";
  reason?: string;
  permissionOverrides?: string[];
  overwrite?: Record<string, unknown>;
}

export interface PostInvocationInput extends HookCommonInput {
  invocationNum?: number;
  initialNumSteps?: number;
}

export interface PostInvocationOutput {
  injectSteps?: InjectedSystemMessageStep[];
  terminationBehavior?: "" | "force_continue" | "terminate";
}

export interface StopInput extends HookCommonInput {
  executionNum?: number;
  terminationReason?: string;
  error?: string;
  fullyIdle?: boolean;
  /** 为 true 时表示当前处于 Stop hook 触发的续跑轮次，必须立即放行防死循环。 */
  continuationActive?: boolean;
}

export interface StopOutput {
  decision: "allow" | "continue";
  reason?: string;
}

export type HookOutput = SessionStartOutput | PreToolUseOutput | PostInvocationOutput | StopOutput;

/** 轻量意图图节点摘要（供 Hook 读取，不依赖 @cartex/core）。 */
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

/** Antigravity plugin.json 规范允许的顶层字段（见 plugin/SKILL.md）。 */
export interface PluginManifest {
  name: string;
  displayName?: string;
  version?: string;
  description?: string;
  logo?: string;
  suggestedPrompts?: string[];
  author?: string | { name: string; url?: string };
  homepage?: string;
  repository?: string | { type: string; url: string };
  disabled?: boolean;
}

export interface PluginValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}
