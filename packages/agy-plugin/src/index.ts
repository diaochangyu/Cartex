// @cartex/agy-plugin 的唯一对外入口。其他包只能引用这里导出的内容。
export {
  PLUGIN_ALLOWED_FIELDS,
  PLUGIN_BUNDLE_REL_DIR,
  validatePluginBundle,
} from "./manifest.ts";
export {
  countMisalignedEdges,
  findCartexDir,
  findPendingLockedProposalTargets,
  loadCartexSnapshot,
  matchOwnedModules,
  type CartexLocation,
} from "./hooks/cartex-state.ts";
export { handleSessionStart, resolveWorkspaceRoot } from "./hooks/session-start.ts";
export {
  handlePreToolUse,
  isCommandMutatingCartex,
  isTargetInsideCartex,
} from "./hooks/pre-tool-use.ts";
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
  HookInterfaceSummary,
  HookNodeSummary,
  HookOutput,
  HookProposalOp,
  HookProposalSummary,
  HookToolCall,
  InjectedSystemMessageStep,
  PluginManifest,
  PluginValidationResult,
  PreToolUseInput,
  PreToolUseOutput,
  SessionStartInput,
  SessionStartOutput,
  StopInput,
  StopOutput,
} from "./types.ts";
