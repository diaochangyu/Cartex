// @cartex/mcp 的唯一对外入口。其他包只能引用这里导出的内容。
// 遵循 ADR-0020：由 mcp 重导出版本号常量，供 hosts 通过既有 hosts--depends--mcp 边使用（hosts 禁依 core）。
export { CARTEX_GITHUB_REPO, CARTEX_VERSION } from "@cartex/core";
export {
  APP_TOOL_NAMES,
  MODEL_TOOL_NAMES,
  clientSupportsMcpAppsUi,
  createCartexMcpServer,
  startStdioMcpServer,
  type CartexMcpInstance,
} from "./server.ts";
export {
  APP_ONLY_META,
  READONLY_APP_TOOL_NAMES,
  executeAppTool,
  registerAppTools,
  type AppToolCallResult,
} from "./tools-app.ts";
export { registerModelTools, type ModelToolsCanvasOptions } from "./tools-model.ts";
export {
  openBrowserUrl,
  safeTokenEqual,
  startWebCanvasServer,
  type WebCanvasServerHandle,
  type WebCanvasServerOptions,
} from "./web-canvas.ts";
export {
  startHttpMcpServer,
  type HttpMcpServerHandle,
  type HttpMcpServerOptions,
} from "./http-mcp.ts";
export {
  CANVAS_MIME_TYPE,
  CANVAS_RESOURCE_URI,
  FALLBACK_CANVAS_HTML,
  loadCanvasHtml,
} from "./resource.ts";
export {
  CartexRuntime,
  computeMilestoneProgress,
  findExistingCartexDir,
  isHubNoiseDirName,
  mergeLayouts,
  projectShouldBeStale,
  readActiveWorkspaceFile,
  readKnownWorkspaces,
  resolveCartexDir,
  scanHubWorkspaces,
  selectCartexDirFromRoots,
  selectInitialWorkspace,
  type AutoRescanConfig,
  type HubWorkspaceEntry,
  type ScanHubOptions,
} from "./state.ts";
export {
  assertSafeHttpsUrl,
  auditCartexTarball,
  buildManualUpgradeCommand,
  buildOfficialTarballUrl,
  buildSystemdRestartEnv,
  checkForUpdates,
  compareSemver,
  detectInstallEnvironment,
  detectSystemdUnit,
  isValidSemver,
  normalizeSemver,
  performSafeUpgrade,
  validateMirrorBaseUrl,
  type AuditedTarballInfo,
  type AutoRestartCapability,
  type CheckUpdateOptions,
  type DetectEnvironmentOptions,
  type PerformUpgradeOptions,
} from "./upgrade.ts";
export {
  SnapshotLruCache,
  listCartexHistory,
  loadCartexSnapshot,
  readGitHeadSha,
  resolveGitContextForPath,
} from "./history.ts";
export {
  AtlasLruCache,
  BlobTextLruCache,
  ParsedGraphLruCache,
  clearHistoryV2Caches,
  createHistoryV2Caches,
  loadContractTextDiff,
  loadHistoryAtlas,
  resolveSafeGitRef,
  type HistoryV2Caches,
} from "./history-v2.ts";
export {
  ABSENT_HASH,
  captureHashes,
  classifyProposalZone,
  fileHash,
  findStaleHashes,
  normalizeContractPath,
  reviewProposal,
  safeCartexRelPath,
  submitProposal,
  touchedFiles,
} from "./proposals.ts";
export { propagateDeprecationStale, runVerify, syncStalePropagation } from "./verify.ts";
export {
  clearWorktreeOverlayCache,
  computeProjectWorktreeOverlay,
  isValidGitSha,
  matchGlobPattern,
  parseNullSeparatedPaths,
  parseStatusPorcelainZ,
  parseWorktreeListPorcelain,
  resolveContractRepoRelPaths,
  type ParsedWorktreeEntry,
  type WorktreeOverlayOptions,
} from "./worktree-overlay.ts";
export {
  AppNoteInputSchema,
  ConfirmCriterionInputSchema,
  MarkReviewedInputSchema,
  ModelNoteInputSchema,
  ProposalOpSchema,
  ProposeInputSchema,
  ReviewProposalInputSchema,
  SetMaturityInputSchema,
  type AppToolsMode,
  type CartexServerOptions,
  type ProposeResult,
  type ReviewProposalResult,
  type SetMaturityResult,
  type VerifyRunResult,
  type WebCanvasClientConfig,
} from "./types.ts";
