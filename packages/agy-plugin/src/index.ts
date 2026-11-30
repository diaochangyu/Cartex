// @cartex/agy-plugin 的唯一对外入口。其他包只能引用这里导出的内容。
export {
  CLAUDE_PLUGIN_BUNDLE_REL_DIR,
  PLUGIN_ALLOWED_FIELDS,
  PLUGIN_BUNDLE_REL_DIR,
  validateClaudePluginBundle,
  validatePluginBundle,
} from "./manifest.ts";
export {
  canonicalizePath,
  countMisalignedEdges,
  findCartexDir,
  findPendingLockedProposalGate,
  findPendingLockedProposalTargets,
  fingerprintOf,
  loadCartexSnapshot,
  matchesAnyPathPattern,
  matchOwnedModules,
  type CartexLocation,
} from "./hooks/cartex-state.ts";
export { handleSessionStart, resolveWorkspaceRoot } from "./hooks/session-start.ts";
export {
  analyzeShellCommand,
  handlePreToolUse,
  isCommandMutatingCartex,
  isTargetInsideCartex,
  type CommandAnalysis,
} from "./hooks/pre-tool-use.ts";
export { handlePostInvocation } from "./hooks/post-invocation.ts";
export { handleStop } from "./hooks/stop.ts";
export { dispatchHook, normalizeEventName, runHookFromStdin } from "./hooks/engine.ts";
export type {
  AgyHostUiContextRef,
  CartexAppToolName,
  CartexHookSnapshot,
  CartexMcpServerConfigRef,
  CartexModelToolName,
  HookCommonInput,
  HookEdgeSummary,
  HookEventName,
  HookHostKind,
  HookInterfaceSummary,
  HookNodeSummary,
  HookOutput,
  HookProposalOp,
  HookProposalSummary,
  HookToolCall,
  InjectedSystemMessageStep,
  PendingLockedGate,
  PendingLockedTarget,
  PluginManifest,
  PluginValidationResult,
  PostInvocationInput,
  PostInvocationOutput,
  PreToolUseInput,
  PreToolUseOutput,
  SessionStartInput,
  SessionStartOutput,
  StopInput,
  StopOutput,
} from "./types.ts";
