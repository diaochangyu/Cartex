// @cartex/hosts 的唯一对外入口（ADR-0020）。其他包只能引用这里导出的内容。
export {
  AGY_PLUGIN_ALLOWED_FIELDS,
  AGY_PLUGIN_BUNDLE_REL_DIR,
  antigravityAdapter,
  validateAntigravityPluginBundle,
} from "./adapters/antigravity.ts";
export {
  CLAUDE_PLUGIN_BUNDLE_REL_DIR,
  claudeCodeAdapter,
  validateClaudePluginBundle,
} from "./adapters/claude-code.ts";
export {
  chatgptAdapter,
  codexAdapter,
  cursorAdapter,
  vscodeAdapter,
} from "./adapters/editors.ts";
export {
  ORCA_PLUGIN_BUNDLE_REL_DIR,
  orcaAdapter,
  validateOrcaPluginBundle,
} from "./adapters/orca.ts";
export {
  detectHostAdapter,
  getHostAdapter,
  listHostAdapters,
  runHostSetup,
} from "./adapters/registry.ts";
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
  recordActiveWorkspace,
  resolveActiveWorkspaceFile,
  resolveUninitializedWorkspace,
  type CartexLocation,
  type RecordWorkspaceOptions,
} from "./core/cartex-state.ts";
export { dispatchCanonicalHook, formatFailClosedDeny, runHookFromStdin } from "./core/engine.ts";
export { evaluateCanonicalHook } from "./core/policy.ts";
export { evaluateAfterTurn } from "./core/post-invocation.ts";
export {
  analyzeShellCommand,
  evaluateBeforeTool,
  isCommandMutatingCartex,
  isTargetInsideCartex,
  type CommandAnalysis,
} from "./core/pre-tool-use.ts";
export { evaluateSessionStart, resolveWorkspaceRoot } from "./core/session-start.ts";
export { evaluateStop } from "./core/stop.ts";
export { CARTEX_RULES_MD, CARTEX_SKILL_MD, CURSOR_RULE_MDC } from "./core/templates.ts";
export {
  normalizeCanonicalEvent,
  type AgentHostUiContextRef,
  type CanonicalHookDecision,
  type CanonicalHookEvent,
  type CanonicalHookInput,
  type CartexAppToolName,
  type CartexCanvasBundlePathRef,
  type CartexHookSnapshot,
  type CartexMcpServerConfigRef,
  type CartexModelToolName,
  type HookEdgeSummary,
  type HookInterfaceSummary,
  type HookNodeSummary,
  type HookProposalOp,
  type HookProposalSummary,
  type HostAdapter,
  type HostBundleFacet,
  type HostHookFacet,
  type HostId,
  type HostSetupContext,
  type HostSetupFacet,
  type HostSetupFileChange,
  type HostSetupResult,
  type HostSetupTarget,
  type PendingLockedGate,
  type PendingLockedTarget,
  type PluginValidationResult,
} from "./spi.ts";
